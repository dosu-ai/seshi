/** `sql` (docs/seshi/session-tools.md): one read-only statement over the views `sessions`,
 * `events` and `llm_calls`, in the dialect of the index's engine. */

/** SQLite on a SQLite index, DuckDB on a LanceDB one (T8). */
export type SqlDialect = "sqlite" | "duckdb";

/** `POST /v1/sql`. */
export interface SqlRequest {
  /** One SELECT, at most 16 KiB. */
  sql: string;
  /** Sessions overlapping this window: an RFC 3339 time or an age (`30d`, `12h`). The last 30
   * days by default, at most 400. */
  since?: string | null;
  until?: string | null;
  /** Rows to return at most: 1 to 1,000, the server's `max_rows` by default. */
  max_rows?: number;
  /** Answer as this owner, with what that owner may read: their own sessions and the org's. Only
   * a service token with `sql` may send it, on a LanceDB index whose sql workers hold a read-only
   * credential (`[search.sql.storage]`) or in a folder. */
  as?: string;
  /** With `as`: that owner's own sessions only, not the org's. */
  own_only?: boolean;
}

/** Who a `sql` answer was answered as, and over which window. */
export interface SqlScope {
  as: string;
  /** `admin`, `service` or `member`; `local` on a serverless laptop's own index. A service that
   * sent `as` is answered as a `member`. */
  role: string;
  /** The service that sent `as`, when it did. */
  by?: string;
  /** Only `as`'s own sessions (`own_only`), not the org's. */
  own_only?: boolean;
  since: string;
  until: string;
}

export interface SqlIndexInfo {
  backend: "sqlite" | "lance";
  dialect: SqlDialect;
  generation?: string;
  /** When the index last caught up with the change feed. */
  updated_at?: string;
}

export interface SqlColumn {
  name: string;
  type: string;
}

/** `POST /v1/sql`'s answer. */
export interface SqlResult {
  /** When it was answered (UTC). */
  now: string;
  scope: SqlScope;
  index: SqlIndexInfo;
  columns: SqlColumn[];
  rows: unknown[][];
  /** It stopped at `max_rows` or 1 MB of rows: add LIMIT or aggregate. */
  truncated: boolean;
  /** The limit that cut it: `rows` (`limits.max_rows`) or `bytes` (`limits.max_bytes`); null when
   * it was not cut. */
  truncated_by: SqlTruncatedBy | null;
  /** The limits this statement ran under: `max_rows` is the request's, at most the server's. */
  limits: SqlResultLimits;
  elapsed_ms: number;
  /** Where the time went, in ms: what the server did before handing the statement to a worker
   * (`server_ms`: finding the index's tables, minting the credential, writing the views), the
   * wait for a worker (`queue_ms`), and, on a LanceDB index, the worker's own phases. */
  timings?: SqlTimings;
}

/** Which limit cut a `sql` answer. */
export type SqlTruncatedBy = "rows" | "bytes";

/** `SqlResult.limits`. */
export interface SqlResultLimits {
  max_rows: number;
  max_bytes: number;
  timeout_ms: number;
}

/** `SqlResult.timings`, in ms. */
export interface SqlTimings {
  server_ms: number;
  queue_ms?: number;
  setup_ms?: number;
  check_ms?: number;
  prepare_ms?: number;
  execute_ms?: number;
}

/** `GET /v1/sql/schema`: what a statement may read, in this server's dialect. */
export interface SqlSchema {
  dialect: SqlDialect;
  /** How to write the dialect, in one line. */
  hint: string;
  /** The three views' `CREATE VIEW`, with each column's type and comment. */
  ddl: string;
  examples: string[];
  scope: SqlScope;
  index: SqlIndexInfo;
  limits: { max_rows: number; max_bytes: number; timeout_ms: number; max_sql_bytes: number };
}
