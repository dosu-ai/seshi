import type { SqlTimings, SqlTruncatedBy } from "@seshi/model";

/** The `sql` worker's protocol (docs/seshi/session-tools.md, "The worker"): one JSON object a
 * line on the worker's stdin and stdout, one request and one response at a time. */

export interface SqlLimits {
  /** SQLite: the watchdog kills the worker past this (SQLite has no interrupt). DuckDB: the
   * worker interrupts the query at this time, and the watchdog kills it 5 s later. */
  timeout_ms: number;
  max_rows: number;
  /** Bytes of JSON the rows may take. */
  max_bytes: number;
  /** SQLite's `hard_heap_limit`, in bytes: held where the SQLite build keeps memory statistics
   * (Bun's own SQLite on Linux), ignored where it does not (macOS's system SQLite). DuckDB's
   * `memory_limit`, with nothing spilled to disk. */
  memory_bytes?: number;
  /** DuckDB's `threads` (2). SQLite runs a query on one. */
  threads?: number;
}

/** A statement over a SQLite index: the file, opened read-only. */
/** Set to `duckdb` in the environment of a pool that serves a LanceDB index: its workers warm
 * DuckDB before they say they are ready. Workers of a SQLite index never load it. */
export const SQL_ENGINE_ENV = "SESHI_SQL_ENGINE";

/** Set in a DuckDB pool's workers' environment: how many statements one worker runs at once
 * (`[search.sql] queries_per_worker`, 1 when unset). A SQLite worker runs one. */
export const SQL_QUERIES_ENV = "SESHI_SQL_QUERIES";
/** Set to `1` for a DuckDB worker that keeps one database for all its statements, each on its
 * own connection, so the `lance` extension's cache of table metadata and indexes outlives a
 * statement. The server always sets it; tests compare with and without. */
export const SQL_SHARED_ENV = "SESHI_SQL_SHARED";
/** A worker with one database (`SESHI_SQL_SHARED`) replaces it, its cache with it, once its
 * resident memory, with no statement running, has grown this many bytes since the database
 * opened: well before the watchdog's `worker_memory` would kill it. */
export const SQL_RECYCLE_ENV = "SESHI_SQL_RECYCLE_BYTES";

/** A line the pool writes besides a request: stop statement `cancel` now (the worker passed its
 * memory limit). Its answer, if one still comes, is ignored. Only a DuckDB worker that runs
 * several statements at once gets it. */
export interface SqlWorkerCancel {
  cancel: string;
}

export interface SqliteRequest {
  id: string;
  engine: "sqlite";
  setup: {
    /** The SQLite index file, opened read-only. */
    file: string;
    /** `CREATE TEMP VIEW` statements, the caller's scope written in. */
    views: string[];
  };
  sql: string;
  limits: SqlLimits;
}

/** The Lance tables the DuckDB views read: the live generation's, from the index's `meta`,
 * never from a request. */
export interface SqlTables {
  sessions: string;
  events: string;
  llm_calls: string;
}

/** Starts the message of an `internal` failure that came from the sql workers' storage
 * credential (minting a delegated one, or giving it to DuckDB) rather than the worker itself:
 * what `seshi doctor` tells apart to point at `[search.sql.storage]`. */
export const SQL_STORAGE_FAILURE = "the sql workers' storage credential";

/** A statement over a LanceDB index, run by DuckDB through its `lance` extension. The worker
 * reads the bucket with the credential in its own environment or short-lived `storage_options`
 * minted by the parent process (never from a caller's request). */
export interface DuckdbRequest {
  id: string;
  engine: "duckdb";
  setup: {
    tables: SqlTables;
    /** `CREATE TEMP VIEW` statements over `tables`, the caller's scope written in: a
     * connection's own, so statements on one database never see each other's. */
    views: string[];
    /** Short-lived Lance `storage_options` minted by the parent for delegated read-only access
     * (`impersonate_service_account` or `role`), replacing static `SESHI_SQL_STORAGE` when set. */
    storage_options?: Record<string, string>;
  };
  sql: string;
  limits: SqlLimits;
}

export type SqlWorkerRequest = SqliteRequest | DuckdbRequest;

export interface SqlColumnInfo {
  name: string;
  type: string;
}

/** `refused`: the statement check. `bind`: the engine could not compile it (an unknown column,
 * a syntax it does not take). `timeout`, `memory`: a limit stopped it. `runtime`: it failed while
 * running. `unavailable`: this worker cannot run the engine (a binary without DuckDB, or its
 * `lance` extension missing). `internal`: the worker failed. */
export type SqlErrorKind =
  | "refused"
  | "bind"
  | "timeout"
  | "memory"
  | "runtime"
  | "unavailable"
  | "internal";

export interface SqlWorkerError {
  kind: SqlErrorKind;
  message: string;
  /** For `refused`: where, as a 0-based offset into the statement. */
  at?: number;
  /** The pool's watchdog wrote `message`, not the worker: it quotes no row, so every caller may
   * read it. The pool drops it from a worker's own answer. */
  watchdog?: true;
}

/** Where a DuckDB worker's time went, in ms (`SqlTimings` in `@seshi/model` says what each
 * phase covers); a SQLite worker gives none. */
export type SqlWorkerTimings = Required<
  Pick<SqlTimings, "setup_ms" | "check_ms" | "prepare_ms" | "execute_ms">
>;

export type SqlWorkerResponse =
  | {
      id: string;
      ok: true;
      columns: SqlColumnInfo[];
      rows: unknown[][];
      /** The limit that cut the rows, or null. */
      truncated_by: SqlTruncatedBy | null;
      elapsed_ms: number;
      timings?: SqlWorkerTimings;
    }
  | { id: string; ok: false; error: SqlWorkerError };

/** The first line a worker writes, once it is ready for requests. */
export interface SqlWorkerReady {
  ready: true;
  pid: number;
}

/** At most `max_rows` of `raw` (read one past it, which tells a full answer from a cut one) and
 * `max_bytes` of their JSON, each value written by `json`; and which of the two cut them. */
export function capRows(
  raw: readonly unknown[][],
  limits: Pick<SqlLimits, "max_rows" | "max_bytes">,
  json: (value: unknown, column: number) => unknown,
): { rows: unknown[][]; truncated_by: SqlTruncatedBy | null } {
  const rows: unknown[][] = [];
  let bytes = 2;
  for (const row of raw.slice(0, limits.max_rows)) {
    const values = row.map(json);
    bytes += Buffer.byteLength(JSON.stringify(values), "utf8") + 1;
    if (bytes > limits.max_bytes) return { rows, truncated_by: "bytes" };
    rows.push(values);
  }
  return { rows, truncated_by: raw.length > limits.max_rows ? "rows" : null };
}

/** A request before the pool gives it an id. */
export type SqlJob = SqliteJob | DuckdbJob;
export type SqliteJob = Omit<SqliteRequest, "id">;
export type DuckdbJob = Omit<DuckdbRequest, "id">;
