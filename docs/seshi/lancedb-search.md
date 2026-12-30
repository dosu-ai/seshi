# A shared search index on LanceDB: design

Status: phases 1 to 3 are built: the seam, `LanceIndex` behind it, and its deployment (config,
the worker and read-only API instances, the server build, the CLI, `doctor`, docs). Where the
build found this design wrong, the text says so and what was done instead
([prefixes](#query-semantics), [the binary](#the-binary-the-server-build),
[phase 3](#where-phase-3-departed)).
It follows the scoping work in
[dosu-ai/seshi#43](https://github.com/dosu-ai/seshi/pull/43), which compared ClickHouse, LanceDB
and DuckLake with Moraine, and ran the probes this design relies on
([`search-probe/`](https://github.com/dosu-ai/seshi/blob/8b7d3f9/docs/seshi/search-probe/README.md)).
It is written against `main` at seshi 0.27.0, with `@lancedb/lancedb` 0.41.0 and Bun 1.4.2. The
checks added for this document ran on 24 November 2026, on macOS arm64. The spike (phase 0) ran
on 24 and 25 November on a GCE VM and a GCS bucket, at 1M and 10M records; its scripts and
numbers are in [`search-spike/`](search-spike/README.md), and this document reflects them.

## Summary

Today every API instance keeps its own search index, an SQLite file built from the change feed
(F10.3). This design adds a second backend for teams that run the server: **one index for all
instances, kept in object storage with LanceDB, written by the worker and read by every API
instance.** SQLite stays the default and the only backend in serverless mode.

- **LanceDB** is an embedded library, like SQLite. It has an inverted index with BM25 ranking,
  and it stores tables and indexes as files on a local folder, S3, R2, GCS or Azure. No new
  service runs.
- **One writer.** The worker (X7.2) runs the indexer and commits to the index. API instances
  only query, and pick up new versions within a few seconds.
- **It stays derived** (X6.1). The index can be deleted at any time and is rebuilt from the
  change feeds. Nothing reads it as a store of record.
- **The seam comes first.** `IndexStore` changes into an async `IndexReader` and `IndexWriter`,
  the indexer writes one feed page per `commit()`, and queries carry a parsed tree instead of an
  FTS5 string. SQLite moves onto the new seam first, with no change in behaviour.

The spike ([results](search-spike/README.md)) found it works at 10M records on GCS, which is
about four months of a 50-person team: most searches answer in 0.2 to 1 s. (Its prefix
timings, 2 to 5 s, were taken on an index that missed most matches, and are unmeasured for the
one phase 2 built; see [prefixes](#query-semantics).) Its limit is maintenance, which rewrites the whole index and, as shipped, takes 17 minutes at
that size, so it fits a team up to about 10M records (see [risks](#risks)). The first
version ships one table and revisits that when a team nears it ([past the limit](#past-the-limit)).

What this does not include: analytics (tokens and spend), semantic search, and ClickHouse. The
first two can build on this index later; see [later](#later-analytics-and-semantic-search).

The size is about three and a half weeks for one person after the spike: the seam, the backend,
then deployment. See the [plan](#plan).

## Decisions

| | Decision |
|---|---|
| F10.6 | `[search] backend = "lance"` is a server-only option. SQLite stays the default. Serverless mode always uses SQLite, and laptops ignore the shared config's backend. |
| F10.7 | `IndexStore` splits into an async `IndexReader` (queries, state, the cross-owner feed) and `IndexWriter` (the indexer). The indexer writes one feed page per `commit()`, every writer call names its generation, and queries take a parsed `MatchTree`. SQLite's behaviour does not change. |
| F10.8 | With LanceDB, the worker writes the index and every API instance reads it. The search job's placement is `worker` for this backend, `every` for SQLite. |
| F10.9 | The index lives under `search/` in the store's bucket by default, or at `search.lance.uri`. It is derived (X6.1), holds session text, and is written only by the indexer. spec/layout.md lists it. |
| F10.10 | A feed page is written content tables first and the cursor last: for `events`, an indexed `mergeInsert` and then a `delete` of the old rows of replaced and removed sessions; for the others, one `mergeInsert` each. Writes are idempotent, so a crash part-way is repaired by reading the page again. |
| F10.11 | A rebuild writes a new generation beside the live one and switches when it has caught up. Search keeps answering from the old one. Only the first build answers 503. |
| F10.12 | Retracted and redacted text is hidden at the next commit, and leaves the bucket within `search.lance.scrub` (a day by default), when the worker rewrites `events`, `sessions` and any other table that holds deleted rows. |

## How it runs

```text
              change feeds, metadata, traces (the bucket: the store of record)
                                    │ read
                                    ▼
        worker ── Indexer ── LanceIndex (IndexWriter) ──commit──▶  search/<deployment>/
                                                                     meta.lance
                                                                     <gen>/events.lance
                                                                     <gen>/sessions.lance
                                                                     <gen>/cursors.lance, seen.lance, changes.lance
                                                                         ▲
        API instance ── SearchService ── LanceIndex (IndexReader) ───────┘ read
        API instance ── SearchService ── LanceIndex (IndexReader) ───────┘ read
```

- The **worker** runs the `search-index` job. It reads every owner's change feed as today, plans
  each page with the same `Indexer`, and calls `commit()`. After a pass it runs maintenance
  (`optimize()`, and the scrub when due).
- **API instances** open the tables read-only with `readConsistencyInterval` set (5 seconds by
  default), so they see new versions within that time. LanceDB's default is to never check,
  which would freeze a reader on the version it opened. They open the tables at start-up and
  keep them: in the spike the first query on a new connection took 1 to 3 s at 10M records,
  reading index metadata from the bucket.
- `GET /v1/changes/all` is served from the index's copy of the feed, as today. Every instance
  can serve it, because the copy is in the shared index.
- A deployment without a worker (cron-only, X7.1) runs the job from cron: `seshi sync search`,
  one budgeted pass. It refuses while a worker's heartbeat is fresh, since `LanceIndex`
  assumes one writer (concurrent commits conflict, and `meta.trash`'s read-modify-write would
  lose entries). Progress is in the index's cursors, so a long first build spans several
  runs.

## The seam

`backend.ts` today defines `SearchBackend & FeedState`, implemented by `SqliteIndex`. It is
shaped for an embedded database where every call is cheap:

- `transaction(fn)` takes a callback. LanceDB has no transaction across tables, and reads made
  inside `fn` would not see the writes buffered in it.
- `apply()` and `remove()` work one session at a time. In LanceDB that would be one commit, and
  so one table version, per session.
- The indexer reads the index during a page: the held session for a continuation's `base`, and,
  since 0.16, the held session's `format` for feed entries that lack one (`Indexer.named()`).
- A search makes four calls: `readyAt()`, `query()`, `caughtUpAt()` and `counts()`.
- `SearchService.open()` constructs `SqliteIndex` directly.

The new seam replaces `SearchBackend`, `FeedState` and `transaction()`. `IndexedSession`,
`IndexedEvent`, `SessionUpdate`, `BackendMatch`, `BackendHit`, `BackendResults`, `FeedPosition`
and `FeedRow` stay as they are.

```ts
// query.ts: parseQuery returns this, and each backend compiles it.
export interface MatchItem {
  /** Words as typed, lower-cased; more than one is a phrase (`src/app.ts` → src, app, ts). */
  tokens: string[];
  /** `word*` or `"a phrase"*`: the last word is a prefix. */
  prefix: boolean;
}

export interface MatchTree {
  /** Every group must match one record; within a group, any item will do. */
  all: MatchItem[][];
  /** A record holding any of these does not match. */
  none: MatchItem[];
}

// backend.ts
export interface BackendQuery {
  match: MatchTree; // was the FTS5 string
  viewer: Viewer;
  owners?: readonly string[];
  agent?: string;
  repo?: string;
  branch?: string;
  harness?: string;
  agent_version?: string;
  model?: string;
  labels?: Labels;
  source?: string;
  since?: number;
  until?: number;
  sort: SearchSort;
  limit: number;
  offset: number;
  matches: number;
}

/** What a search reports about the index, read in one go. */
export interface IndexState {
  /** When the live generation first caught up; undefined before any has. */
  ready_at?: string;
  caught_up_at?: string;
  sessions: number;
  events: number;
  generation: string;
  /** A rebuild in progress: the generation being built and how far it has read. */
  building?: { generation: string; read_through?: string };
}

/** The API's side: SearchService.search, status and changes. Reads the live generation. */
export interface IndexReader {
  /** A file path, or a bucket URI. Never credentials. */
  location(): string;
  /** One read; the backend may cache it for a few seconds. */
  state(): Promise<IndexState>;
  query(query: BackendQuery): Promise<BackendResults>;
  /** The cross-owner feed (`GET /v1/changes/all`); null until every feed has been read once. */
  feed(
    after: FeedPosition | undefined,
    limit: number,
  ): Promise<{ entries: FeedRow[]; more: boolean; through: string } | null>;
  close(): Promise<void>;
}

/** The indexer's side. Every call names the generation it reads or writes, so a run that
 * started before a reset never writes into a rebuild. */
export interface IndexWriter {
  /** The generation writes go to: the live one, or the one being built. */
  generation(): Promise<string>;
  /** Every owner's cursor, once a pass. */
  cursors(gen: string): Promise<Map<string, string>>;
  /** Which of `keys` were already processed (within the lag window). */
  seen(gen: string, owner: string, keys: readonly string[]): Promise<Set<string>>;
  /** What the index holds of these sessions; missing and removed ones are absent. */
  sessions(
    gen: string,
    owner: string,
    archives: readonly string[],
  ): Promise<Map<string, IndexedSession>>;
  /** One feed page. Writing a page twice changes nothing. */
  commit(page: PageCommit): Promise<CommitResult>;
  /** Every owner's feed has been read after `through` (for the cross-owner feed). */
  readThrough(gen: string, through: string): Promise<void>;
  /** A full pass ended at `at`. The first for a generation being built makes it live. False
   * when `gen` is no longer the one writes go to. */
  passDone(gen: string, at: string): Promise<boolean>;
  /** Start a new generation and return it. SQLite empties its file (searches answer 503 until
   * it catches up); LanceDB builds beside the live generation. */
  reset(): Promise<string>;
  /** Housekeeping after a pass: LanceDB's optimize() and scrub; nothing for SQLite. */
  maintain(signal: AbortSignal): Promise<void>;
}

export interface PageCommit {
  generation: string;
  owner: string;
  /** Sessions to index: a replace, or a continuation checked against its `base`. */
  updates: SessionUpdate[];
  /** Tombstones, and sessions no longer admitted. `scrub` when the reason was a deletion,
   * retraction or redaction, so the text must leave the bucket. */
  removals: { archive: string; read_at: number; scrub: boolean }[];
  /** For the cross-owner feed. */
  feed: { name: string; entry: ChangeEntry }[];
  seen: { key: string; at: number }[];
  cursor: string | undefined;
  /** Forget processed keys stamped before this (epoch ms). */
  forgetBefore: number;
}

export interface CommitResult {
  /** `generation` is no longer the one writes go to; nothing that matters was written. */
  stale: boolean;
  /** Continuations whose `base` was not what the index held: plan these again. */
  refused: string[];
  removed: number;
}

export type IndexStore = IndexReader & IndexWriter;

/** What SearchService calls in place of `new SqliteIndex(...)`. */
export type OpenIndex = (options: IndexOptions) => Promise<IndexStore>;
// sqliteIndex({ path }) and lanceIndex(config.search.lance, store)

/** The index cannot be reached, or timed out: the API answers 503, the CLI exits 7. */
export class IndexUnavailable extends Error {
  readonly code = "index_unavailable";
}
```

How the indexer uses it:

- **A pass** reads `generation()` and `cursors(gen)` once.
- **Each page** reads `seen()` and `sessions()` for the archives the page names, plans, then
  calls `commit()`. `Indexer.named()` takes the held `format` from what `sessions()` returned
  instead of reading the index again. A `refused` continuation is planned again and sent in a
  second `commit()`, as `drain()` does today. `stale` ends the pass.
- **After a pass** it calls `readThrough()`, `passDone()` and `maintain()`.

`SqliteIndex.commit()` is today's transaction body. The other changes are mechanical but touch
many call sites, because they become async: `Indexer.pass`, `drain` and `plan`;
`SearchService.status`, `ready`, `search` and `changes`; `readFeed`; the job's `backlog()`; and
`seshi search --status`. `SearchStatus.path` becomes `location`.

Excerpts move out of the backend. SQLite fills `BackendMatch.marked` from FTS5's `snippet()`,
as today. LanceDB returns each matched record's text, and a shared `excerpt(text, tree)` in
`snippet.ts` marks it: it finds the query's words in the text and takes a window of about 24
words with the most of them. `highlights()` reads its output, so the API's offsets keep their
meaning.

## Where the index lives

By default the index is under the store's bucket, at `search/<deployment>/`. Everything else in
the bucket is either the store of record or a server's own files (`config/`, `runtime/`,
`worker/`). `search/` is a third kind: derived, rebuildable, and safe to delete. spec/layout.md
gets an entry saying so, and that it holds redacted session text, so the same people may read it
as may read traces.

Using the bucket means no new storage or credentials: `lanceIndex()` derives LanceDB's
`storageOptions` from `[store]` (endpoint, region, keys, the Azure account or SAS, GCS
credentials). Every store URL seshi accepts maps onto one LanceDB supports: `file://` to a
folder, `s3://` and `r2://` to S3 with an endpoint, `gs://` and `az://` to their own schemes.

`search.lance.uri` overrides the location, for a separate bucket or a local folder on a
single-host deployment. It then takes its own credentials in `[search.lance]`.

Inside the location:

```text
search/<deployment>/
  meta.lance                         key/value: schema, deployment, events, live and building generation, …
  <gen>/events.lance                 one row per searchable record
  <gen>/sessions.lance               one row per session
  <gen>/cursors.lance                owner → cursor
  <gen>/seen.lance                   the lag window's processed keys
  <gen>/changes.lance                the copy of every change entry, for GET /v1/changes/all
```

`<gen>` is a short random id, new on every rebuild.

## Tables

**`events`**: one row per searchable record. Session fields used as filters are copied onto
every row, because LanceDB has no joins.

| Column | Type | Notes |
|---|---|---|
| `id` | string | `owner/archive_id/content_hash/event_index`; the `mergeInsert` key |
| `owner`, `archive_id` | string | |
| `content_hash` | string | The trace the record is in |
| `event_index` | int32 | |
| `role` | string | `user`, `assistant`, `tool_call`, … |
| `tool_name` | string, nullable | |
| `ts` | timestamp(ms), nullable | The event's own time |
| `text` | string | Redacted, as stored; at most `MAX_INDEXED_CHARS` (32 KiB) |
| `text_prefix` | string | Each distinct word's first 2 to 8 letters, folded, space-separated (see [prefixes](#query-semantics)) |
| `format`, `origin_agent` | string | Copied from the session, for `agent` |
| `repo`, `branch`, `harness`, `agent_version`, `source_id` | string, nullable | Copied from the session |
| `models` | list\<string\> | Copied from the session |
| `labels` | list\<string\> | Copied from the session as `key=value`. Label keys cannot hold `=`, so the first `=` splits them. |
| `visibility` | string | `org` or `owner` |
| `session_updated` | timestamp(ms) | For `since`, `until` and `sort = recent` |

Indexes on `events`:

- full text on `text`: the default `simple` tokenizer, `lowercase` and `asciiFolding` on,
  `stem: false`, `removeStopWords: false`, and **`withPosition: true`**, which phrases need and
  which 0.41.0 does not default to;
- full text on `text_prefix`: the same `simple` tokenizer, without positions (see
  [prefixes](#query-semantics));
- `labelList` on `models` and `labels`; `bitmap` on `visibility`, `role` and `format`; `btree`
  on `id`, `owner`, `archive_id` and `session_updated`.

A session's visibility change, a new branch name or new labels rewrite that session's `events`
rows in the next page's `mergeInsert`. That is rare, and costs one commit like any other page.

**`sessions`**: one row per session. It answers `sessions()` for the indexer, the session fields
of each result, and the counts in `state()`.

| Column | Type | Notes |
|---|---|---|
| `owner`, `archive_id` | string | The key (`id` = `owner/archive_id`) |
| `format`, `session_id`, `origin_agent`, `native_session_id` | string | |
| `project`, `branch`, `repo`, `harness`, `agent_version`, `source_id`, `visibility` | string | |
| `models` | list\<string\> | |
| `labels` | string | JSON, as SQLite keeps it |
| `started_at`, `ended_at` | timestamp(ms), nullable | |
| `updated_at` | string | As the metadata says |
| `updated_ms` | int64 | |
| `traces` | list\<string\> | The traces held; checked when a session is continued |
| `read_at` | int64 | When the indexer read the metadata; an older read is refused |
| `removed` | bool | A tombstone, so a late update read earlier is refused |

**Feed state**: `cursors (owner, cursor)`, `seen (owner, key, at)` and
`changes (stamp, owner, name, entry)`, with `entry` as JSON. `meta (key, value)` sits outside
the generations and holds the schema (`seshi/search-lance/1`), the deployment, `search.events`,
the live and building generations, `ready_at`, `caught_up_at`, `feed_through`, the session and
event counts, and the scrub's state: `scrub_due`, `scrubbed_at`, `scrub_started_at` and
`scrub_beat_at` while one runs, `scrub_tried_request` (the request it started with), and after
one fails `scrub_failed_at`, `scrub_error` and `scrub_failures`.

## Query semantics

`lanceIndex()` compiles the `MatchTree` into one LanceDB full-text query:

| Feature | SQLite (FTS5) | LanceDB |
|---|---|---|
| Words in one record | `"a" AND "b"` | One `MatchQuery("a b")` with `Operator.And` on `text` |
| `"a phrase"`, `src/app.ts` | phrase | `PhraseQuery` on `text` |
| `a OR b` | `OR` | A `Must` clause holding a `BooleanQuery` of `Should` clauses |
| `-word`, `NOT word` | `NOT` | `MustNot` clause |
| A mix of the above | | A `BooleanQuery`: the plain words as one `Must` clause of the `Operator.And` kind, then the rest |
| Case and accents | `unicode61 remove_diacritics 2` | `lowercase` and `asciiFolding` |
| `word*` | prefix | A clause on `text_prefix`, then a check in TypeScript (below) |

A `BooleanQuery` of one `Must` clause per word gives the same matches but, at 10M records, took
4.7 s for two common words where one `MatchQuery` with `Operator.And` took 0.5 s
([spike](search-spike/README.md#after-commits-before-optimize-and-the-cap)). So the compiler
uses `BooleanQuery` only when the tree has more than plain words.

**Tokenizing.** LanceDB tokenizes the query with the index's tokenizer, so documents and
queries agree. Its `simple` tokenizer splits on anything that is not a letter or digit, as
`unicode61` does. `asciiFolding` folds to ASCII where FTS5 only removes accents, so a few
characters (`ß`, `æ`) compare differently. The conformance suite lists them; it is not worth a
normalizer of our own.

**Prefixes.** LanceDB has no prefix query. This design first put the text in `text_prefix`
under an ngram index (`prefixOnly`, lengths 2 to 12). Building phase 2 found that wrong on
0.41.0: the ngram tokenizer takes prefixes of the whole value, not of each word, so it holds only
the record's first word (`hello deploy` is found by `hel*` and not by `dep*`), and it does not
honour `Operator.And` (any of the query's ngrams will do). That is why `dep` "found" `delta
pepper` in the check on 24 November. The spike's prefix timings were taken on that index, so
they measured a candidate set that missed most matches.

Instead, the writer puts each distinct word's first 2 to 8 letters, folded (lower-cased, accents
removed), in `text_prefix` as space-separated tokens, indexed with the plain `simple` tokenizer.
`deplo*` is then one `MatchQuery("deplo")` on `text_prefix`, whose candidates are exactly the
records with a word starting `deplo`. A prefix longer than 8 letters looks up its first 8. When
the query holds a prefix, each candidate's text is read and the whole query checked in
TypeScript, word by word after the same folding (`matchesTree`), which handles a longer prefix,
`"a phrase"*` (the phrase of the complete words, plus the prefix clause), a prefix in an OR, and
`-dep*`, which is never a `MustNot` clause because a shared prefix token is not a match.
Prefixes must be at least 2 letters: `d*` is a 400 on LanceDB, where SQLite accepts it. A test
(`lance.test.ts`) fails if a LanceDB upgrade starts indexing every word's ngram prefixes, so
the column could go back to the ngram index. The column is larger than the text it stands for
(about four tokens per distinct word), and prefix latency at 10M records is unmeasured; the
spike's prefix numbers above do not apply.

**Filters** are one SQL `where` string on `events`, applied before the search:

- owner: `owner IN (…)`, with aliases folded in;
- visibility: nothing for `viewer.everything`; `owner IN (own)` for `viewer.ownOnly` (X5.10);
  otherwise `visibility = 'org' OR owner IN (own)`;
- agent: `format = … OR origin_agent = …`;
- repo: `lower(repo) = lower(…) OR repo LIKE '%/…'`, as SQLite matches it;
- branch, harness, agent version and source: equality;
- model: `array_has_any(models, […])`; labels: `array_has_all(labels, ['k=v', …])`. Both were
  checked on 0.41.0, with a search, using the `labelList` indexes;
- since and until: `coalesce(ts, session_updated)` in the range, as today.

LanceDB takes the filter as SQL text, with no bound parameters. Every value goes through one
`sqlString()` (`@seshi/lance`'s `query.ts`) that doubles quotes and refuses control characters, and `LIKE`
values also escape `\`, `%` and `_` (with `ESCAPE '\'`). Backslashes are literal in LanceDB's
SQL strings. Request values are checked before they get there (`checkRequest`), and the
conformance suite searches with quotes, backslashes and `%` in every filter.

`SearchService` still checks each result against the session's live metadata before it returns
it (F10.4), so the filter only needs to be fast, not authoritative.

**Grouping and paging** happen in TypeScript, over the Arrow result. The spike compared
DuckDB for the same steps and kept TypeScript ([below](#duckdb-compared-in-the-spike)).

1. One search selects `owner`, `archive_id`, `session_updated`, `_score` and the row id
   (`_rowid`) for every matching record, up to `search.lance.max_scored_rows` (10,000 by default) for relevance and
   `max_recent_rows` (100,000) for recent. LanceDB returns 10 rows unless a limit is set, so
   the limit is always set. At 10M records the smaller cap brought broad queries from 1.3 s
   to 0.5 s; the recent page needs the larger one because its windows (step 3) fill from it.
2. Records are grouped by session: `best` is the top `_score`, `hits` the number of records.
   `total` is the number of sessions. When the cap was reached, `total` is a lower bound:
   `BackendResults.capped` says so, and phase 3 shows it in the response ("at least N").
   Counts are not what search is mainly for, so this is accepted.
3. Sessions are sorted by `best` or by `session_updated`, and `offset` and `limit` applied.
   Cursors stay offsets capped at `MAX_OFFSET`. The capped records are the best-scored ones,
   which is right for relevance but not for `sort = recent`. So when a recent search reaches
   the cap, it runs again with a window on `session_updated` going back from now (a day, a
   week, a month), and stops at the first window that fills the page without reaching the cap.
   When none does, it takes the largest window that did not reach the cap and fills the page
   from a search of the sessions before it; when even a day reaches the cap, that day. The
   total is still a lower bound (`capped`). A continued session's earlier rows keep their
   older `session_updated` (rewriting a long session's rows on every continuation would cost
   too much), so it is placed by its newest matching row. Rows with no time of their own are
   the exception: `since` and `until` read their session's time, as SQLite does, so a
   continuation writes those again with the new one.
4. One read of `sessions` for the page, and one `takeRowIds()` read of `events` for the best
   `matches` records of each session, with their text, role, tool name and time. `excerpt()`
   marks them. Row ids are valid only for the table version they came from, so steps 1 and 4
   run on the same pinned `events` handle. Reading the ~150-byte `id` column for every
   candidate instead touched nearly every page of that column on object storage.

### DuckDB, compared in the spike

DuckDB's `lance` extension can do steps 1 to 3 in SQL: `lance_fts(path, 'text', query, k = …)`
grouped by session. The spike ran both on the same GCS tables
([results](search-spike/README.md#duckdb)), and TypeScript groups searches:

- **Slower.** At 1M, DuckDB took 2 to 4 times as long as TypeScript's search and grouping
  (`error`: 1.5 s against 0.66 s). At 10M it took 15 to 17 s for any broad query, against about
  1 s.
- **Words only.** `lance_fts` reads its query as words joined by OR: `error test`,
  `error AND test` and `+error +test` all matched the same 858,473 records at 1M, and
  `"flaky checkout test"` matched 608,391 where the phrase matches 5,050. It has no AND, phrase
  or NOT, so it could group only single-word queries.
- **Filters after the top `k`.** Its `filter` argument works only on namespace-backed tables.
  An outer `WHERE` applies after the top `k`, so visibility drops matches (at 10M, 38,642
  sessions against 42,205 for `error`).
- **Memory.** Asking for every match at 10M overflowed Arrow's 2 GB string offsets, then ran
  out of 32 GB.

DuckDB still has a place in analytics ([later](#later-analytics-and-semantic-search)), over
plain columns with no full-text search.

Searches include rows not yet in the index (LanceDB scans them), so a record is searchable as
soon as its page is committed. `fastSearch()` is not used.

**Scores** are BM25 `_score`, higher is better. SQLite's are FTS5's. Both are documented as
comparable within one answer only.

## Ingest

The indexer is the same class, reading the same feeds. What changes is what one write is.

**One writer.** For this backend the `search-index` job's placement is `worker`. API instances
never write. X7.3 still holds: a second worker by mistake is harmless, because writes are
idempotent, `sessions` rows are versioned by `read_at`, and a refused continuation is planned
again. Two writers committing at once to one table conflict, and LanceDB retries or fails the
later commit; the job reports a failure and the next pass reads the page again.

**One page, in order.** `commit(page)` writes into the tables of the generation it names:

1. Check, with no write: each continuation's `base` against what `sessions()` read. Refused
   ones are left out of the page and returned.
2. `events`: `mergeInsert("id")` of the page's records, `whenMatchedUpdateAll` and
   `whenNotMatchedInsertAll`, in slices of at most 10,000 rows (`MERGE_ROWS`) and about 16 MiB
   (`MERGE_BYTES`: each row's strings in UTF-8 and 8 bytes for each other value). It finds
   matches through the btree index on `id`. A merge's hash join holds its whole input in
   LanceDB's memory pool (150 MB a core unless `LANCE_MEM_POOL_SIZE` says otherwise): in one
   merge, a page of a backfill of 48 long sessions (12,000 records each) asked for 628 MB of a
   4-core host's 600 MB, failed with `Resources exhausted`, and was read and failed again on every
   pass, so those sessions were never indexed. Sliced, the same backfill indexed in under three
   minutes (`scripts/bench/ingest.ts`). The memory a merge takes follows its bytes, so a slice
   of large events is cut sooner. `llm_calls` is written the same way.
3. `events` again: one `delete()` of the rows of sessions the page replaces or removes that the
   page did not write: `archive_id IN (…) AND content_hash NOT IN (…)`, through the btree on
   `archive_id`. Inserting first means a replaced session never disappears from search; for
   the few seconds between the two commits it can count its old and new records together.
4. `sessions`: one `mergeInsert` of the page's sessions, including tombstones.
5. `changes`: the page's feed entries, by `mergeInsert` on `(stamp, owner, name)`.
6. `seen`, then `cursors`.

The scoping probe wrote `events` in one commit instead, with `whenNotMatchedBySourceDelete`
limited to the replaced and removed sessions. That is correct, but LanceDB scans the whole
table to find the rows a page does not hold, even with the limit. In the spike a page took
1.3 s at 1M records and 8.6 s at 10M. Split, it took 0.8 s at 10M
([commits](search-spike/README.md#commits)).

A crash anywhere leaves the cursor behind the content. The next run reads the same entries and
indexes each session from its metadata as it is now, which is idempotent (spec/layout.md,
"Reading"). `events` comes before `sessions`, so a session row never names traces whose records
are missing. The feed copy is safe for the same reason as today: `feed_through` moves only after
the rows up to it are written.

Each commit makes a table version, so a page costs six or seven commits. At the default
`search.interval` that is fine: a 50-person team adds about one record a second, and a page
commits about 700 a second as shipped. A first build is different: a year of that team is
about 32M records, which is half a day or more one page per commit. So while a generation is being
built, `IndexWriter.batchRecords` asks the indexer to gather one owner's pages until they hold
50,000 records (events and session rows), and commit them as one `PageCommit`, the same steps
over the union; plain `add()` of 100,000-row batches wrote 14,000 records a second in the spike.
As shipped, a first build ran at 2,300 records a second at 1M records (7 minutes) and 1,950 at
10M (86 minutes, against the spike's 26), and through the `Indexer` reading a store at 1,400 a
second at 1M (12 minutes). A commit of 50,000 records takes about 8 s; the rest is the
build-time `optimize()` below (phase 2), which grows with the table and runs every 100,000
rows, so its total grows with the square of the build: 31% of the time at 1M, 53% at 10M. By
that curve a year of a 50-person team (32M records) takes about ten hours to build, eight of
them in `optimize()`.

**Commits by bytes.** Outside a build too, `IndexWriter.batchBytes` (`search.lance.batch_bytes`,
32 MiB) bounds what one commit holds, so a worker's memory follows the setting rather than the
shape of its backlog. The indexer reads a page into the batch a few entries at a time and,
once the batch holds about that many bytes (`planBytes`: each event's text in UTF-8 three
times, for the word prefixes LanceDB indexes beside it, and 256 bytes a row for the rest),
commits it with its cursor at the last entry in it, as if the page had ended there. A step
starts at one entry, at most doubles after a step that added rows, and shrinks so a step's
sessions come to about a quarter of the bytes by the last step's average, never past eight
entries. So a commit holds about `batch_bytes` and a quarter more; past that, one step's
sessions: one session when sessions are large, and at most eight when long sessions follow
short ones. `limits.max_upload_bytes` bounds each upload, not a session sent in several, so
the setting does not bound one session. A session is never split across commits: a replace
inserts its new rows and deletes the old in one commit. The estimate counts what the batch's
plans write, not the earlier rows of a session that `commit()` rewrites when a continuation
changes a field its events copy (visibility, branch, labels): those are read from the table
and written again beside the batch, by the merge's own byte slices (`MERGE_BYTES`). Once caught up,
each page still ends its commit, so its sessions are searchable at once. Before, one page of up
to 500 entries was one commit, so a backlog of long sessions put all of them in memory at once.
The SQLite index has the bound too, fixed at 32 MiB (`IndexWriter.sizedBatchBytes`). There a step
takes up to 32 sessions while the logs left to read, by their metadata, come to at most that.

Measured with `scripts/bench/ingest.ts --backlog` (every session uploaded first, then the
worker started on them, on a 4-core host), the server's peak resident memory:

| Backlog | main (one page a commit) | 32 MiB | 64 MiB |
|---|---|---|---|
| 3,000 sessions of 30 events (100 MB uploaded) | 0.94 GB | 0.89 GB | |
| 300 sessions of 450 events (200 MB) | 1.80 GB | 1.15 GB | |
| 60 sessions of 4,500 events (420 MB) | 3.35 GB | 1.86 GB | 2.02 GB |
| 20 sessions of 13,500 events (430 MB) | 3.16 GB | 2.50 GB | 2.14 GB |

What still grows with the backlog is the table itself, which every compaction rewrites the
full-text index of. Smaller commits cost CPU: each that leaves `optimize_rows` unindexed rows is
followed by a compaction of `events` (spaced by `MID_PASS_REST`), so the 60-session backlog
took 97 CPU-seconds in 3 compactions against main's 47 in 1, with up to three
cores busy. Peaks move by a few hundred MB between runs with when those compactions fall: in the
20-session backlog, each session of about 20 MB is a commit of its own at 32 MiB, and the
last compaction ran over the full table.

Each session is in a commit once, unless a byte cut falls between two of its entries: one
named again on a later page is planned again from its metadata as read then, and both plans start from what the index held before the batch, which is
what `commit()` checks them against. The cursor moves to the last page's end, still only after
the content, so a crash part-way is repaired by reading the batch's pages again. Once the
generation has caught up, each page is committed on its own, so it is searchable at once.
SQLite never gathers: a transaction per page costs it nothing.

The gathering is the indexer's, not the writer's. A writer that buffered pages would answer
`commit()` before writing, so it could not say which updates it refused, and the indexer would
plan the next page from `sessions()` that do not show the pages it holds. It stays within one
owner: `cursors`, `seen` and the checks are per owner, and a build's time goes to the records,
not to a commit per owner. A batch also ends at a pass's budget of entries (5,000), so a feed
that keeps naming a few long sessions, whose records a new plan replaces rather than adds to,
still commits and lets the pass stop. A session planned again on a later page reads only the
traces it has not read yet: during a build the index holds nothing of it, so without that every
page naming it would read all of its traces again. A page that replaces a session drops what the
batch read of it, because a redaction backfill rewrites a trace under the same hash. A new generation's tables get their indexes once,
when the build has caught up, instead of after every batch: at 10M records the spike wrote the
tables in 12 minutes and built every index in 5.

## Maintenance

`maintain()` runs after each pass, on the worker:

- **`optimize()`** compacts small fragments, adds new rows to the indexes and prunes old
  versions. In the spike it cost about as much as building the indexes again, however little
  had changed: 58 s at 1M records and 8 to 9 minutes at 10M, after ten small pages. As shipped,
  `maintain()` optimizing every table took 135 s at 1M and 17 minutes at 10M (13 GB of
  memory).
  0.41.0's TypeScript API has no option to only append to the indexes. Skipping it costs too:
  at 10M, with 18,000 rows from ten pages unindexed in ten small fragments, broad searches
  took two to three times as long (`error` 2.9 s instead of 1.3 s), and a rare word 400 ms
  instead of 240 ms ([maintenance](search-spike/README.md#maintenance)). So it runs every
  `search.lance.optimize` (an hour), only when something was committed, which at 10M records
  is about 28% of the worker's time. That cost grows with the table; past about 10M records it
  is the limit on this design (see [risks](#risks)). `cleanupOlderThan` is now minus 15
  minutes, so a reader on an older version finishes its query. `deleteUnverified` stays off,
  as LanceDB advises while other processes may read.
- **Memory after a compaction.** LanceDB frees what a compaction used, but glibc keeps most of
  it in the process: after a session of 1 GB, a server sat idle at 10 GB with 0.5 GB in use. So
  a compaction of a generation's tables, and a scrub, end with glibc's `malloc_trim(0)`
  (`trim.ts`), which gives it back; without glibc it does nothing. It blocks the event loop for
  about 0.1 s for each GB given back. The peak is the compaction's own, and stays. glibc still
  keeps the free end of each of its arenas (up to eight a core), so memory creeps up over many
  compactions, more slowly than before: after 60 on a nearly constant index, 2.1 GB where it was
  3.9 GB. Limiting the arenas to two as well (`mallopt`, before LanceDB is imported) kept that at
  0.8 GB, but compactions took about a quarter longer on 8 cores, so it is not set.
- **The scrub** is how deleted text leaves the bucket. A check on 24 November deleted one
  session (10 rows) from a 20,000-row table and ran `optimize()` twice: the deleted rows were
  still in the data file, hidden by a deletion file. LanceDB compacts a fragment only when
  enough of it is deleted, and 0.41.0's TypeScript API has no option to force it. So when a
  page removes a session with `scrub: true`, or replaces one in a redaction backfill
  (`SessionUpdate.scrub`, from the entry's `reason`), the worker sets `scrub_due` in `meta`.
  The backfill needs the flag: it may rewrite a trace in place under the same hash, so the
  page deletes nothing and `mergeInsert` updates the same rows, which leaves the old text in
  a data file that only older table versions name, with no deleted rows to show for it. Once
  a day (`search.lance.scrub`), if a scrub is due, the worker rewrites `events` and `sessions`
  (always, for that reason) and any other table that holds deleted rows: it copies the live
  rows into a new table in the same generation, indexes it, switches `meta` to it, and
  deletes the old table, with all its versions, after the 15-minute grace. The copy's scalar
  indexes are built over its first million rows and extended by `optimize()` after each
  further million (`scrubPartRows`), and its full-text indexes once it is filled; see
  [the scrub at 10M](#the-scrub-at-10m-records) for why. A test checks the bytes: after the
  scrub and the grace, no file holds the removed or redacted text. Indexing
  pauses during the scrub. On GCS the spike confirmed the problem (1,293 deleted rows before
  and after `optimize()`) and timed the scrub: 73 s at 1M records and 8 minutes at 10M, most
  of it the full-text indexes. As shipped it took 89 s at 1M, and **failed at 10M**: after
  copying the rows, building the copy's btree on `events.id` ran out of LanceDB's memory pool
  (1.2 GB by default; `Resources exhausted`), twice. With `LANCE_MEM_POOL_SIZE` at 8 GB it
  finished in 11 minutes (4.5 of them indexing `text_prefix`), at 10.9 GB of memory. A failed scrub leaves
  `scrub_due` set, so every later pass tries it again instead of `optimize()`, and leaves a copy
  of `events` that nothing drops ([risks](#risks)). The copy is fully indexed and compact, so a scrub also does what
  `optimize()` would, and the worker skips `optimize()` on a pass that scrubs.
- **A failed scrub** must not leak storage or stop the worker. It drops the copy it was making
  (unless `meta` already names it: a switch whose write landed before it failed), records
  `scrub_failed_at`, `scrub_error` and `scrub_failures` in `meta`, and leaves `scrub_due` set.
  `maintain()` then optimizes as on any other pass and throws the error, so the job's run
  records it and the worker's log has all of it. The worker tries again an hour later, then
  two, four and so on, at most a day apart, or on its next pass after `seshi search --scrub`:
  a request other than the one the failed scrub started with (`scrub_tried_request`), compared
  by value since the CLI and the worker read different clocks. Meanwhile every pass indexes and
  runs `optimize()` as usual. A scrub stopped by its signal (a graceful shutdown) is not a
  failure: it drops its copy and clears its keys.
- **A scrub that stops part-way** (the worker killed out of memory, or a deploy) cannot record
  anything itself. It sets `scrub_started_at` when it starts and moves `scrub_beat_at` on at
  most once a minute as it goes. A pass that finds a beat older than 30 minutes, longer than
  any one step, records the failure the same way. A newer beat is another worker's scrub:
  seshi asks for one worker (X7.2) but does not enforce it, and a rolling deploy runs two for a
  while, so that pass leaves the scrub, its copy and the upkeep alone. Each scrub, and each
  failure, first drops any table of the live or building generation that `meta` neither names
  nor holds in the trash, so a copy left by a killed scrub goes too. Two workers that start a
  scrub on the same pass are not guarded against. A finished scrub empties every one of these
  keys in the write that sets `scrubbed_at`, so a worker killed just after it is not taken for
  one that stopped.
- **Reporting.** `state()` returns a failure as `scrub_failed`. `seshi search --status`,
  `seshi doctor --config` (`search-scrub`, a warning) and the job's backlog (`scrub_failures`)
  show it, and while a deletion is due they say its text is still in the bucket. A finished
  scrub clears it.

The bound for deleted text is therefore `search.lance.scrub` plus the grace: a day and a quarter
of an hour by default, while scrubs succeed. That is weaker than SQLite, which clears the text
in the pass that applies the delete, and `docs/search.md` says so, as it already says the SQLite
file holds session text. An operator who needs it sooner runs `seshi search --scrub`, which asks the worker to scrub on its next pass.

### The scrub at 10M records

The re-measure of 25 November found the scrub failing at 10M records on GCS: after copying
`events`, building the copy's btree on `id` over the whole table ran out of LanceDB's memory
pool (`Resources exhausted` in `ExternalSorterMerge`), twice. That pool is 150 MB a core
unless `LANCE_MEM_POOL_SIZE` says otherwise (1,200 MB on an `e2-standard-8`); with 8 GB the
scrub finished in 11 minutes.

A larger pool was not the fix. LanceDB reads `LANCE_MEM_POOL_SIZE` from the process's
environment, and Bun's `process.env` does not reach a native library's `getenv`, so seshi
cannot set it from config: only whoever starts the worker can. And how much the sort needs
depends on where the table is read from, not only its size: on local disk the same 10M-row
btree built in a 20 MB pool, while through an object store it failed in 1,200 MB. So the
scrub sorts less at a time instead. It builds the copy's scalar indexes over the first 1M
rows, and after each further 1M `optimize()` adds them, which sorts only the new rows and
merges them into the index. Measured on an Apple M-series laptop (12 cores) with the 10M
index of the re-measure's generator, the pool set to 1,200 MB as on an `e2-standard-8`:

| Where | How | Copy and scalar indexes | Whole scrub | Peak memory |
|---|---|---|---|---|
| Local S3 (rustfs) | whole table at once (before) | fails after 12 minutes, as on GCS | fails | 10.2 GB |
| Local S3 (rustfs) | 1M-row parts | 4.8 minutes | 7.1 minutes | 14.6 GB |
| Local disk | whole table at once (before) | 1.2 minutes (100 MB pool) | 4.1 minutes | 14.7 GB |
| Local disk | 1M-row parts | 2.9 minutes (100 MB pool) | 5.7 minutes | 14.3 GB |

In a 300 MB pool, a 2-core host's, the parts finished too (4.1 minutes on local S3 without the
full-text indexes). At 1M records there is one part, so the scrub is as before (34 s on local
disk). The parts
cost about 90 s at 10M on local disk, the nine `optimize()` calls; that buys a sort that no
longer grows with the table. Most of the memory is not LanceDB's pool: the copy's reads, and
building `text_prefix`'s full-text index, which the pool does not bound.

## Rebuild

`reset()` starts a new generation beside the live one:

1. It writes `building_gen` to `meta` and creates the new generation's tables.
2. `generation()` now names the new one. The worker builds it from every feed's start, as a
   first build does. The live generation stops being updated, so search answers from an index
   that is as old as the rebuild. Rebuilds are rare; keeping both current would double the work.
3. The first `passDone()` for the new generation sets `active_gen` to it and clears
   `building_gen`. API instances switch on their next `state()` read. The old generation's
   prefix is deleted after the grace.

Every writer call names its generation, so a run that started before the reset writes only to
the old one, and `commit()` returns `stale`. A new `INDEX_SCHEMA`, more `search.events` roles,
or keeping the feed copy starts a rebuild the same way (the feed copy is served only from a
generation that kept it). Fewer roles, or another scope, do not: the live generation holds
records the new config leaves out (tool output after `tool_call` is dropped, say), so it stops
answering at once. The new generation is made live from the start, searches wait for it as on
a first build, and the old one is deleted after the grace. That is what SQLite does by wiping
its file. A different `deployment` in `meta` is an error at
start-up, and nothing is deleted: a shared location is not something to wipe on a config typo.

**`seshi search --status`**, with a server config: the location (no credentials), the live
generation, `ready_at`, `caught_up_at`, counts, and, during a rebuild, the building generation
and how far it has read. The job's `backlog()` reports the same, so `seshi workers status` and
`GET /v1/admin/jobs` show it.

**`seshi search --rebuild`**, with a server config: with SQLite it rebuilds this instance's
file, as today. With LanceDB it writes one key, `rebuild_requested`, to `meta` and returns:
the CLI opens the index read-only, and only the worker ever calls `reset()`, in `maintain()`
after its next pass, so there is never a second writer and the build survives the CLI
exiting. **`seshi search --scrub`** writes `scrub_requested` the same way. A worker clears a
request only while it still holds the value it acted on, so one made while it works stays for
the next pass. `--status` lists requests waiting. `--wait` follows the request, the build and
the switch; when nothing has moved for 15 minutes (or 20 indexer intervals) and no worker's
heartbeat is fresh, it gives up and points to `seshi workers status` and `seshi sync search`.

A first draft of phase 3 had the CLI open a full writer and call `reset()` itself. Review
found that this could delete the live index: `reset()` put the generation being built in the
trash while the worker's `passDone()` was still building its text indexes (minutes, at scale),
which then made that generation live, and the grace dropped it. Besides the request, two
guards stay: `passDone()` reads `meta` again before it switches and never makes live a
generation in the trash, and `emptyTrash()` never drops the live generation or a table `meta`
names.

## Config and deployment

```toml
[search]
enabled = true
backend = "lance"               # "sqlite" (the default) or "lance"
interval = "15s"
events = ["user", "assistant", "tool_call"]

[search.lance]                  # all optional
# uri = "s3://other-bucket/seshi-search"   # default: search/<deployment>/ in the store's bucket
read_consistency = "5s"         # how soon API instances see a commit
optimize = "1h"                # only after a commit
scrub = "24h"
max_scored_rows = 10000         # relevance
max_recent_rows = 100000        # sort = recent
# Credentials only when uri is set and differs from [store]: the same fields as [store],
# secrets as { env } or { file }.
```

- `backend` is `z.enum(["sqlite", "lance"])` in `config/src/server/search.ts`, and
  `searchSection` has `lance` (`lanceSection`). `path` is ignored for LanceDB, and the config
  check warns. `[search.lance]` refuses keys and endpoints without a `uri` (the default
  location uses `[store]`'s), and keys of the wrong kind for the uri's scheme. The keys reach
  LanceDB as `storageOptions` (`lanceLocation()` in `@seshi/instance`), with the same
  environment fallbacks as the store (`S3_*`, `AWS_*`, `R2_*`, `AZURE_STORAGE_*`).
- **Server-only.** In serverless mode, laptops ignore `search.backend` and `[search.lance]` in
  the shared config, as they ignore `search.path`. Each laptop's index is limited to its own
  scope (F11.9), and laptops must not write a shared index. (Serverless mode builds its own
  SQLite `SearchService`, so it never reads `search.backend`.)
- **Dependencies.** `@lancedb/lancedb` 0.41.0 and `apache-arrow` 21.2.0, pinned exactly, as
  dependencies of **`@seshi/lance`** (`packages/ts/search/lance`, layer 4), the only package
  that depends on them; `@seshi/search` does not. `lanceIndex()` imports them lazily, only the
  server build's entry imports `@seshi/lance`, the layer check refuses it to anything below the
  app, and the hook's import check (X3.3) keeps it and them off the capture path. The native library is 205 MB on linux-x64 with glibc
  and 171 MB with musl (250 MB on macOS arm64). DuckDB is not a dependency of this design.
- **The binary.** See [below](#the-binary-the-server-build): a server build carries LanceDB,
  and laptops' binaries do not.
- **Installs.** LanceDB lists optional embedding packages (`@huggingface/transformers` and
  `openai`, and through transformers `onnxruntime-node`, `onnxruntime-web` and `sharp`: about
  420 MB) that seshi never imports. The root `package.json`'s `overrides` point both at an
  empty stand-in (`packages/ts/search/lance/no-embeddings`), so no install (laptops' checkouts,
  CI, the image's build stage) fetches them. A Bun patch to LanceDB's `package.json` does not
  work: Bun resolves dependencies from the registry's metadata in `bun.lock`, not from the
  patched file. `--omit optional` does not either: LanceDB's native libraries are optional
  dependencies too. No release channel installs the workspace, so users never fetched them;
  this is for contributors, CI and the image build.
- **Platforms.** The spike ran on linux-x64 under Bun 1.4.2, against GCS with the VM's metadata
  credentials. The conformance suite and the deploy test run on a local folder in every CI run
  (linux-x64) and on macOS arm64, against S3 on rustfs 1.0.5 and against Azure on Azurite 3.38
  (CI's services, and locally). The images and the Linux server binaries are checked on
  linux-arm64 too.
- **GCS.** LanceDB's GCS client has no endpoint option, and cannot write to fake-gcs-server
  (1.49 to 1.56 all answer its uploads `400 invalid uploadType`; checked on 25 November 2026),
  so the GCS variants of both suites run only against a real bucket (`SESHI_TEST_GCS_BUCKET`
  with Application Default Credentials, no emulator), not in CI. A `gs://` index beside a
  `[store] endpoint` that is not Google's, or `STORAGE_EMULATOR_HOST`, is refused, since the
  index would otherwise go to Google while the store goes elsewhere. Without a key LanceDB
  finds Application Default Credentials itself, as the store does; with
  `service_account_key` it is passed on as `google_service_account_key`.
- **Azure** reuses the store's own resolution (`resolveAzureAccess`): config, then
  `AZURE_STORAGE_ACCOUNT`, `AZURE_STORAGE_KEY`, `AZURE_STORAGE_SAS_TOKEN` and the connection
  string, then workload identity, whose variables are passed on for LanceDB's client to
  exchange the federated token itself.
- **`seshi doctor --config <seshi.toml>`** (a new mode: `doctor` was a laptop's check until
  phase 3) checks that the index can be read (a `meta` naming another deployment fails here,
  with LanceDB's error), that the worker's keys can write the location (a probe object written
  and deleted through the store client with the same keys), whether the live generation was
  written under another schema, and how old `caught_up_at` is. It warns when `events` holds
  more than 10M records ([risks](#risks)); it was 20M until the re-measure.

### The binary: the server build

`bun build --compile` bundles every module an entry's imports name, LanceDB's native library
included. Phase 2 kept `lanceIndex()` out of the app (as `@seshi/search/lance`). Phase 3 moved
it to its own package, `@seshi/lance`, and chose a
**server build**: `apps/seshi/src/main-server.ts` imports `@seshi/lance`, registers it
(`provideLance()`), and runs the same `main()`. Nothing `main.ts` reaches imports it, so every
binary built from `main.ts` is as before. `scripts/build-binary.ts --server` builds it, with
`--external @lancedb/lancedb-*-musl`: LanceDB picks its library by libc at run time, which the
bundler cannot decide, so it would otherwise carry the musl one too (172 MB more on x64).
It also refuses to build when the target's native package is not installed (`bun install
--os --cpu`), rather than ship a server with no LanceDB.

It ships two ways, and the laptop channels (install scripts, npm) do not change:

- **The image** (`apps/seshi/Dockerfile`): the build stage installs with `--os=linux
  --cpu=<target>` and compiles with `--server`. A release's image takes the release's own
  `seshi-server-linux-x64` and `-arm64` archives, checked against `SHA256SUMS`, as it took the
  plain Linux archives before, so the image still ships exactly what the release published
  (X2.2).
- **The release** gains those two archives (`scripts/release/build.ts`, Linux only); the
  release job installs with `--cpu='*'` so both find their native package.

A binary without LanceDB refuses `backend = "lance"` when the instance is built
(`LanceMissing`: "needs the server build of seshi…").

The other option was loading LanceDB at run time from beside the binary (with
`NAPI_RS_NATIVE_LIBRARY_PATH` for the native library, and `lance.ts` and `apache-arrow` as an
external bundle). It keeps one binary, but splits the server across files the image must keep in
step, and adds a load path no test of the compiled binary exercises; the server build is one
more entry point through the existing build.

**Stripping LanceDB's library.** LanceDB publishes its Linux libraries unstripped: on
linux-arm64 the symbol table (`.symtab` and `.strtab`, which `dlopen` never reads; it uses
`.dynsym`) is 145 of the library's 426 MB, on linux-x64 36 of 215 MB. The server build strips
the target's library before compiling (`stripLanceNative` in `scripts/build-binary.ts`, which
`--server` and `scripts/release/build.ts` both call), so the Dockerfile's build stage, the
`binaries` job and the release job all embed the stripped one. It drops the symbol table, its
strings and any `.debug*` section and copies every loaded segment byte for byte; it is a few
lines of TypeScript rather than `strip`, because the release job builds the arm64 server on an
x64 runner (and a developer may build both on a Mac), where no `strip` reads the other
architecture's ELF. Its output has the sections, segments and dynamic symbols of `strip
--strip-all`'s, within 24 bytes of its size (`strip` also trims the section-name table). The
file is replaced where `bun install` put it, by a rename (Bun's cache, which node_modules may
hard-link, is untouched); the bundler has no hook to embed a different file, and a stripped
library runs the same, so a second build finds nothing to do.

What stripping costs: **a backtrace from inside LanceDB has no function names.** `.dynsym`
names only the N-API entry points LanceDB exports, so a Rust panic or a crash in the server
build shows LanceDB's frames as `<unknown>`, `??`, or the nearest exported name, which is
wrong. Nothing is kept to undo that, because nothing needs to be: the stripped file's loaded
bytes are the published ones, so the unstripped library on npm, at the version `bun.lock`
pins, is the symbol file. Take a frame's offset into the library (its address minus the
library's load address in `/proc/<pid>/maps`; `RUST_BACKTRACE=full` prints addresses) and look
it up there, for example `addr2line -f -C -e lancedb.linux-arm64-gnu.node <offset>`. Checked on
both architectures: an offset the stripped file names wrongly or not at all resolves to
LanceDB's Rust function in npm's file. The arm64 library also has a GNU build ID, which
stripping keeps; the x64 one has none, so the version is how to find its file. A CI artifact
of the unstripped library or a `.gnu_debuglink` would add a copy of what npm already keeps.

The rest of the gap between the architectures is how LanceDB builds them (`npm-publish.yml` at
0.41): linux-x64 with fat LTO and one codegen unit, linux-arm64 with thin LTO and 16, because
fat LTO ran out of memory on a 32 GiB runner. Stripped, the arm64 library is still 281 MB
against 179 MB on x64 (443,759 functions in its symbol table against 143,487). Building it from
source with fat LTO would likely bring it near x64's size, about 100 MB less again, but takes
a runner with more than 32 GiB of memory and well over an hour per release, so it is a proposal,
not done. Asking LanceDB to strip its release libraries (`strip = "symbols"`) would make the
step above unnecessary.

Two other ways were measured or ruled out. Bun cannot compress what `--compile` embeds (its
only related flag, `--asset`, embeds files as they are). Shipping the library beside the binary
(`NAPI_RS_NATIVE_LIBRARY_PATH`) moves the bytes to another layer without removing any, so it
does not shrink the image, and it brings back the split the server build avoided.

Measured on 25 November 2026, macOS arm64 host, Bun 1.4.2 (what releases use) unless noted:

| | macOS arm64 | linux-x64 | linux-arm64 |
|---|---|---|---|
| `seshi` (laptops; unchanged but for 50 KB of phase 3 code) | 71.9 MB | 91.0 MB (41.0 MB gz) | 90.9 MB (41.0 MB gz) |
| `seshi` server build, LanceDB unstripped | 339.9 MB | 308.9 MB (119.4 MB gz) | 519.8 MB (166.0 MB gz) |
| `seshi` server build, stripped | (not stripped) | 273.0 MB (114.9 MB gz) | 374.9 MB (147.4 MB gz) |
| Image, before (plain binary) | | 203 MB | 225 MB |
| Image, server build, unstripped | | 420 MB (181 MB gz) | 654 MB (230 MB gz) |
| Image, server build, stripped | | 384 MB (176 MB gz) | 509 MB (208 MB gz) |

The images were built with `docker build` from the Dockerfile, whose `oven/bun:1.4-slim` stage
was Bun 1.4.5 that day: its binaries are larger than 1.4.2's (118.4 MB plain; 336.3 MB and
547.2 MB server unstripped, 300.3 MB and 402.3 MB stripped). An image's gz is `docker save`
through `gzip -1`, about what a pull transfers. A symbol table compresses well, so stripping
saves far more on disk than in a download: 36 and 145 MB on disk, 5 and 22 MB pulled. So the
server build adds 181 MB to the amd64 image and 284 MB to the arm64 one. Both images were
checked: `backend = "lance"` builds and serves an index on `/data`, and `seshi doctor --set
search.backend=lance` passes, on arm64 natively and on amd64 under emulation; the stripped
server binaries also indexed an uploaded session and found it with `seshi search`.

### Where phase 3 departed

- **The image grows by 181 MB on amd64 and 284 MB on arm64** (above), not "about 205 MB": 218
  and 430 MB until the server build stripped LanceDB's library.
- **`doctor` had no server mode.** The design assumed `seshi doctor` with a server config;
  `doctor` only checked a laptop's sessions. Phase 3 added `seshi doctor --config`.
- **`seshi sync search`** is new: the design said a cron-only deployment "runs the job from
  cron" but named no command.
- **`--rebuild` and `--scrub` are requests the worker carries out** (`rebuild_requested`,
  `scrub_requested` in `meta`), not writes from the CLI; see [rebuild](#rebuild) for the race
  that a writer in the CLI caused.
- **LanceDB is its own package**, `@seshi/lance` at `packages/ts/search/lance`, so
  `@seshi/search` no longer depends on LanceDB or Arrow, and LanceDB's embedding packages are
  overridden away (see Installs above).
- **API responses** carry `capped: true` when the total is a lower bound, and the CLI prints
  "at least N".

**Tests.**

- A **conformance suite** written once against `IndexStore`: today's `sqlite.test.ts`, the
  relevant parts of `indexer.test.ts`, `service.test.ts` and `feed.test.ts`. It runs against
  SQLite and against LanceDB on a temporary folder in every CI run. It checks matches, phrases,
  prefixes, NOT, filters (with quotes and `%` in the values), visibility and `ownOnly`, grouping
  and paging, order by recency, continuation, replace, retraction, the scrub, the feed copy,
  rebuild and `stale`. Tests of FTS5-specific output (excerpt text, scores) stay SQLite-only.
- **Crash tests** inject a failure between each step of `commit()` and check that reading the
  page again gives the same index.
- **S3**: the same suite against rustfs when `SESHI_TEST_S3_ENDPOINT` is set, as the store's live
  S3 test is gated. CI already runs rustfs (pinned by digest), so no new service is needed.

## Later: analytics and semantic search

Neither is in the first version. Two choices now keep them open:

- The indexer's pass gets a list of sinks, so a later `llm_calls` table (model, provider, times,
  token counts, `stop_reason`, failures, one row per call in a trace) is a second sink, not a
  second indexer. It uses the same keys, generations and scrub, so a retracted session leaves
  spend reports too. Prices are a separate table applied at query time, because traces record
  tokens, not money.
- Totals include owner-only sessions (decided 24 November 2026). F10.4 governs which sessions
  a search shows, not what they add up to; a report never lists an owner-only session to
  someone who could not open it.
- Aggregation goes through DuckDB's `lance` extension, in-process. In the probe it answered
  counts and group-bys over 1M rows in 5 to 50 ms. A `usage_daily` rollup kept by the indexer
  would keep reports small at any team size seshi expects.

Semantic search (F10.5) can add a vector column and index to `events`, and LanceDB's hybrid
search combines it with BM25.

ClickHouse stays the answer if analytics outgrows an in-process engine: over about a billion
raw rows queried ad hoc, many concurrent dashboard users, or rollups that must update as rows
arrive. The scoping PR has the comparison and the thresholds.

## Alternatives considered

- **ClickHouse** ([scoping](https://github.com/dosu-ai/seshi/blob/8b7d3f9/docs/seshi/clickhouse-search.md)).
  Its `text` index is GA from 26.2 and it was the fastest at aggregation in the probe. But it
  is a service to run, it has no BM25 (a formula in SQL would stand in), and without
  transactions a replace needs per-session epochs and a separate delete. For search at seshi's
  scale it costs more than it gives.
- **DuckLake with Moraine.** Parquet and a catalog in the bucket, queried by DuckDB. It is an
  analytics store with no text index or BM25, so it does not serve search.
- **Keeping per-instance SQLite.** It stays the default. Its cost is that every instance reads
  every feed and holds a full copy, which a shared index removes.

## Sizes

Sampled on 24 November 2026 from Dosu's own captured sessions: 5,014 sessions from 14 people
over six weeks, mostly Claude Code (72%) and Codex (17%). Only aggregate counts were read. A
session counts its largest trace, since later uploads repeat earlier records.

| Per session | Median | p90 | p99 | Mean |
|---|---|---|---|---|
| Searchable records (user, assistant, tool call) | 37 | 194 | 1,242 | 107 |
| All events, with tool results | | | | 190 |
| LLM calls (2,071 sessions that report usage) | 25 | 138 | 729 | 71 |

A searchable record averages about 900 characters. A person made a median of 7 sessions on a
day they worked, and a mean of 24: agents that start many short sessions pull the mean up. With
the mean, a person adds about 2,500 searchable records and 1,700 LLM calls per working day:

| Team | Searchable records per year | LLM calls per year |
|---|---|---|
| 50 people | ~32M | ~21M |
| 500 people | ~320M | ~210M |
| 5,000 people | ~3.2B | ~2.1B |

These are heavy, early users, so treat the table as an upper estimate. It is about twice the
guess in the scoping PR.

In the bucket, the index as shipped took 7.4 GB at 1M records and 43.5 GB at 10M after a first
build (all tables, their indexes, and versions inside the 15-minute grace): 2 to 3.6 times the
spike's `events.lance`, partly the `text_prefix` column. Built through the `Indexer` from a
store, 1M records took 10.3 GB beside a 622 MB store.

## Risks

- **Pre-1.0 library.** LanceDB's full-text index is its own and recent, and 0.41.0 differs from
  its docs (`withPosition`). Pin exact versions, run the conformance suite on every upgrade, and
  keep SQLite as the default.
- **Deleted text stays up to a day.** Stated above, bounded by the scrub, and on demand with
  `--scrub`. Longer when a scrub fails: then it is retried with a backoff of up to a day, and
  `--status`, `seshi doctor --config` and the job's backlog say so ([maintenance](#maintenance)).
  If LanceDB's TypeScript API gains a way to force deletion materialization, the
  scrub becomes an `optimize()` option.
- **Maintenance grows with the table, and sets the size limit.** `optimize()` and the scrub
  each rewrite the indexes of the whole table. As shipped, on an `e2-standard-8`, `optimize()`
  took 135 s at 1M records and 17 minutes at 10M (13 GB of memory), twice the spike's, with
  indexing paused; hourly, that is 28% of the worker's time at 10M. By that line a year of a
  50-person team ([sizes](#sizes), about 32M records) costs about an hour per run, which an
  hourly `optimize()` cannot keep up with. So this design fits an `events` table up to about
  10M records, and `seshi doctor` warns above 10M (it was 20M before the re-measure). The
  first version ships one `events` table, and the limit is revisited when a deployment nears
  it; see [past the limit](#past-the-limit).
- **The scrub needs memory at 10M records.** It failed there in the re-measure: building the
  copy's btree on `events.id` over the whole table ran out of LanceDB's default memory pool.
  It now builds the copy's scalar indexes over 1M rows at a time, and a failed scrub drops its
  copy and backs off; it still peaks near 15 GB at 10M records, so size the worker's host for
  it ([the scrub at 10M](#the-scrub-at-10m-records)).
- **Prefix queries are slow:** about 6 s at 10M records, 10 s beside a word, and 11 to 16 s
  sorted by recent (1.1 to 1.5 s at 1M). Its candidates are exact, but each one's text is read
  from the bucket and checked, up to the cap, so it did worse than the spike's 4.6 s, not
  "no worse" as this design expected ([query semantics](#query-semantics)). Ways to cut it:
  check candidates in score or time order only until the page is full (the total becomes an
  estimate), a lower cap for prefix queries, a minimum length of 3, or a narrowing filter (a
  label and a model brought `deplo*` to 3.6 s). The column also makes `events` larger than the
  design assumed ([sizes](#sizes)).
- **The recent sort is slower than the spike's** for broad words: 3.6 s at 10M against 0.6 s,
  because it searches at the 100,000 cap before it looks back a day, a week, a month. Starting
  from the day window would avoid the large search for any word a day holds enough of.
- **Cold reads from object storage.** On GCS the first query on a new connection took 1.2 to
  3.8 s for words, and 8 to 19 s for prefixes at 10M, so instances keep their tables open. Each
  search reads from the bucket (150 to 350 ms for a rare word), and each read is a billed
  request.
- **A first build is slow:** 86 minutes at 10M records, and about ten hours for a year of a
  50-person team, most of it the build-time `optimize()` ([ingest](#ingest)). Search answers
  from the old generation, or SQLite, meanwhile.
- **Image size.** About 181 MB more in the amd64 image and 284 MB more in the arm64 one, with
  LanceDB's library stripped ([the binary](#the-binary-the-server-build)); laptops' binaries
  carry none of it. A fat-LTO arm64 build of LanceDB would likely save about 100 MB more.
- **SQL text in filters.** No bound parameters, so escaping is the only defence. One function
  does it, and the suite tests it with hostile values.

## Past the limit

The first version keeps one `events` table, and `seshi doctor` warns above 10M records. When a
deployment nears that, these are the ways on, cheapest change first:

- **Delta indexes.** Lance's Rust and Python layers can index only new rows without merging
  them into the main index (`num_indices_to_merge`). LanceDB 0.41.0's TypeScript
  `OptimizeOptions` has no such option, and whether full-text indexes support it, and how
  searches across several deltas perform, is untested. If it works, the limit mostly goes
  away with no change to the tables.
- **Hot and cold tables.** A small `events_hot` holds about the last week and is optimized
  hourly; a large `events_cold` is rebuilt nightly or weekly as rows move over, with the scrub
  folded into that move. Changes to old sessions go to `events_hot` with a delete in
  `events_cold`. Every search queries both and merges, so BM25 scores differ only between two
  tables. The cold rebuild still grows with size but runs daily, not hourly.
- **One table per month.** Only the current month takes writes and `optimize()`. A search then
  runs once per month (12 queries for a year), each with its own cold-read and prefix cost,
  and BM25 scores from different months are not quite comparable. The recent sort gains, as
  it can stop after the newest months.
- **Another engine** for large teams, behind the same [seam](#the-seam).

Splitting by owner is ruled out: team searches span every owner. `LanceIndex` names its tables
through one function, so a split changes the writer and the merge, not the query compiler.

## Open questions

None. The month split moved to [past the limit](#past-the-limit), and TypeScript or DuckDB for
grouping searches is settled: [TypeScript](#duckdb-compared-in-the-spike).

## Plan

| Phase | What | Size |
|---|---|---|
| 0. Spike | Done, 24–25 November ([results](search-spike/README.md)): latency at 1M and 10M records on GCS, TypeScript against DuckDB for grouping, prefix checks, commit, `optimize()` and scrub times, and the image size. Re-measured on the shipped code on 25 November ([re-measure](search-spike/README.md#re-measure-of-the-shipped-code-25-november-2026)): slower prefixes, recent sort and maintenance, and a scrub that fails at 10M; the doctor's limit moved from 20M to 10M. | Done |
| 1. Seam | `IndexReader` and `IndexWriter`, `drain()` onto `commit()`, `MatchTree`, `state()`, `IndexUnavailable`, the `OpenIndex` factory, `SearchStatus.location`, `excerpt()`. SQLite only, with no change in behaviour; existing tests keep their assertions. | 4–6 days |
| 2. Backend | Done: `LanceIndex` (`lance.ts`, `lance-query.ts`, `lanceIndex()` as `@seshi/search/lance`; phase 3 moved them to `@seshi/lance`): tables and `meta`, `commit()`, the query compiler, filters and escaping, grouping, prefixes, `maintain()` with the scrub, generations. The conformance suite on SQLite, a folder and S3, and the crash tests. While a generation is being built, its tables are optimized every 100,000 committed rows, so the scalar indexes `mergeInsert`, `delete` and the lookups use keep up. A build gathers each owner's pages into commits of 50,000 records (`IndexWriter.batchRecords`; see [ingest](#ingest)). | 1.5 weeks |
| 3. Deploy | Done: the config schema (`[search.lance]`, with `storageOptions` from `[store]` or its own keys), `worker` placement for this backend and `readOnly` for API instances, the server build ([the binary](#the-binary-the-server-build)), `capped` ("at least N"), `--status`, `--rebuild`, `--wait` and `--scrub`, `seshi sync search`, `seshi doctor --config`, spec/layout.md's `search/` entry, and docs. An end-to-end test runs a worker process from `main-server.ts` and a read-only API instance on a folder and on S3. | 1 week |
| Later | `llm_calls` and DuckDB analytics; semantic search. | Separate decisions |

Phase 1 is worth doing on its own: it makes the indexer's writes explicit and removes the
`transaction(fn)` callback, whichever backend follows.
