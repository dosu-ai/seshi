import type { OpenIndex } from "./backend";
import type { DuckdbRequest, SqlWorkerResponse } from "./sql/protocol";

/** Logging sink for LanceDB upkeep events (compactions, skips, failures). */
export interface LanceLogger {
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

/** What the server configures the LanceDB index with (`[search.lance]`, F10.6). `@seshi/lance`'s
 * `LanceIndexOptions` adds what only its tests set. */
export interface LanceSettings {
  /** A folder, or a bucket URI LanceDB takes (`s3://`, `gs://`, `az://`). Never credentials:
   * those go in `storageOptions`. */
  uri: string;
  storageOptions?: Record<string, string>;
  /** How soon, in seconds, a reader sees another process's commit (5). 0 checks on every read. */
  readConsistency?: number;
  /** `optimize()` at most this often, in ms, and only after a commit (an hour). */
  optimizeEvery?: number;
  /** Compact changed tables sooner, without waiting for `optimizeEvery`, once a table's version
   * has advanced this many times since the last `optimize()` (64). */
  optimizeCommits?: number;
  /** Optimize `events` sooner once its full-text index has this many unindexed rows (10,000),
   * keeping search latency bounded between full compactions. */
  optimizeRows?: number;
  /** A commit of the indexer's holds about this many bytes of rows (32 MiB): it ends part way
   * through a page once it holds them, so a worker's memory follows this rather than its
   * backlog. 0 for no bound: a page (or a build's gathered pages) is one commit. */
  batchBytes?: number;
  /** A search scans the `events` rows not yet in the full-text index only while there are at
   * most this many (by default one fewer than `optimizeRows`). From there a compaction is running
   * or due: the search reads the index alone, and finds those rows once it has indexed them. 0
   * never scans by the count. A missing full-text index scans the whole table up to this many
   * rows (20,000 when unset). Every page is decided alone, so the pages of one search can be
   * read in different ways. */
  scanRows?: number;
  /** A due scrub at most this often, in ms (a day). */
  scrubEvery?: number;
  /** Rows a relevance search scores at most (10,000). */
  maxScoredRows?: number;
  /** Rows a recent search reads at most (100,000). */
  maxRecentRows?: number;
  /** Whether to populate and index `text_prefix` for `word*` queries (true). */
  prefix?: boolean;
  /** LanceDB Session index cache capacity in bytes (512 MiB). */
  indexCache?: number;
  /** LanceDB Session metadata cache capacity in bytes (128 MiB). */
  metadataCache?: number;
  /** An API instance: it reads and never writes, not even `meta`. */
  readOnly?: boolean;
  /** Structured upkeep logs (compactions, skips, failures). */
  log?: LanceLogger;
}

/** Opens the LanceDB index from its settings: `lanceIndex` in `@seshi/lance`. */
export type LanceOpener = (options: LanceSettings) => OpenIndex;

let lance: LanceOpener | undefined;

/** Give this process the LanceDB backend (F10.6). Only the server build's entry point calls it
 * (`apps/seshi/src/main-server.ts`): `@seshi/lance` puts LanceDB's native library in the
 * compiled binary, which laptops' binaries must not carry. */
export function provideLance(open: LanceOpener): void {
  lance = open;
}

/** The LanceDB backend, when this build carries it. */
export function lanceBackend(): LanceOpener | undefined {
  return lance;
}

/** `sql` on a LanceDB index (docs/seshi/session-tools.md, T9): DuckDB and its `lance`
 * extension, run in the `sql` worker process. `duckdbSql` in `@seshi/sql`. */
export interface SqlEngine {
  /** Open, configure and warm the next query's database, while the worker is idle; nothing when
   * one is warm already. A failure
   * (the `lance` extension missing) is kept and answered to each query. */
  warm(): Promise<void>;
  /** Run one request in a database `warm()` made, then close it. Several may run at once, up
   * to the worker's `SESHI_SQL_QUERIES`, each in its own database. */
  run(request: DuckdbRequest): Promise<SqlWorkerResponse>;
  /** Interrupt request `id` if it is running: its answer is `memory`. */
  cancel?(id: string): void;
  /** A script that starts a worker with this engine under Bun, for a process run from source
   * (`bun run`, tests): a compiled binary runs `seshi sql-worker` instead. */
  script: string;
}

let sqlEngine: SqlEngine | undefined;

/** Give this process DuckDB for `sql` on a LanceDB index. Only the `-sql` server build's entry
 * point calls it (`apps/seshi/src/main-server-sql.ts`): `@seshi/sql` puts DuckDB and its
 * extension's loader in the compiled binary, which no other build carries. */
export function provideSql(engine: SqlEngine): void {
  sqlEngine = engine;
}

/** DuckDB, when this build carries it. */
export function sqlBackend(): SqlEngine | undefined {
  return sqlEngine;
}
