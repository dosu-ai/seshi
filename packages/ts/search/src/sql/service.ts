import { OwnerAliases, type Principal, seesEverything } from "@seshi/auth";
import { parseTime } from "@seshi/config";
import type {
  SqlIndexInfo,
  SqlRequest,
  SqlResult,
  SqlSchema,
  SqlScope,
  Visibility,
} from "@seshi/model";
import { sqlBackend } from "../backends";
import { MEMORY_INDEX } from "../paths";
import { type SearchService, SearchUnavailable } from "../service";
import type { Viewer } from "../viewer";
import { MAX_SQL_BYTES } from "./check-sqlite";
import { SqlBusy, SqlPool, type SqlPoolStatus, scriptWorkerCommand } from "./pool";
import {
  SQL_ENGINE_ENV,
  SQL_QUERIES_ENV,
  SQL_RECYCLE_ENV,
  SQL_SHARED_ENV,
  SQL_STORAGE_FAILURE,
  type SqlErrorKind,
  type SqlJob,
  type SqlTables,
  type SqlWorkerError,
} from "./protocol";
import { SQL_DIALECT_HINT, SQL_EXAMPLES, type SqlWindow, sqlSchema, sqlViews } from "./views";

const DAY_MS = 86_400_000;
/** The window when none is given: the last 30 days. */
export const SQL_DEFAULT_WINDOW_MS = 30 * DAY_MS;
/** The longest window a query may read. */
export const SQL_MAX_WINDOW_MS = 400 * DAY_MS;
/** The most rows an answer holds, whatever `max_rows` asks. */
export const SQL_MAX_ROWS = 1_000;
/** The most bytes of JSON the rows of an answer take. */
export const SQL_MAX_BYTES = 1024 * 1024;

export interface SqlSettings {
  /** Worker processes (2 on a server, 1 on a laptop). */
  workers: number;
  /** A query's time, in ms (15 s): the watchdog kills the worker past it. */
  timeout: number;
  /** SQLite's `hard_heap_limit` in bytes (1 GiB), where the SQLite build holds it; DuckDB's
   * `memory_limit`, with nothing spilled to disk. */
  memory: number;
  /** DuckDB's threads per worker (2). */
  threads: number;
  /** The watchdog kills a worker whose resident memory passes this. Unset, it is
   * `defaultWorkerMemory` of the statements one worker runs at once. */
  workerMemory?: number;
  /** Rows per answer, at most `SQL_MAX_ROWS` (1,000). */
  maxRows: number;
  /** Statements one caller may have running or waiting at once (2). */
  perCaller: number;
  /** Statements one DuckDB worker runs at once (1). A SQLite worker runs one. */
  queriesPerWorker: number;
  /** A DuckDB worker keeps one database for all its statements, each on its own connection
   * with its own views, so the `lance` extension's cache outlives a statement (true; false
   * only for tests that compare the two). Memory and threads are then the worker's,
   * `queriesPerWorker` × `memory` and × `threads`, and it replaces the database once, idle,
   * it holds a quarter of `workerMemory` more than when it opened. Not a server setting. */
  shareDatabase?: boolean;
  /** `perCaller` for named callers, by `SqlCaller.key` (an owner id: `svc:dashboards`). */
  callers: Readonly<Record<string, number>>;
}

/** `[search.sql] worker_memory` when unset: 2 GiB, or room for `queries` statements of
 * `memory` each and 512 MiB for DuckDB and its `lance` extension, when that is more. */
export function defaultWorkerMemory(queries: number, memory: number): number {
  return Math.max(2 * 1024 ** 3, queries * memory + 512 * 1024 ** 2);
}

/** The queue a pool keeps: at least 8, and room for two callers at the largest allowance. The
 * queue is shared, so a caller with a large allowance can still be refused while others fill
 * it. */
export function sqlMaxQueue(settings: Pick<SqlSettings, "perCaller" | "callers">): number {
  return Math.max(8, 2 * Math.max(settings.perCaller, ...Object.values(settings.callers)));
}

export const DEFAULT_SQL_SETTINGS: SqlSettings = {
  workers: 2,
  timeout: 15_000,
  memory: 1024 ** 3,
  maxRows: SQL_MAX_ROWS,
  threads: 2,
  perCaller: 2,
  queriesPerWorker: 1,
  shareDatabase: true,
  callers: {},
};

/** How long past its timeout the watchdog waits for a DuckDB query, which the worker
 * interrupts itself at the timeout. SQLite has no interrupt: its worker is killed at once. */
export const SQL_DUCKDB_GRACE_MS = 5_000;

/** How long a DuckDB worker has to start before it is killed and replaced: it loads DuckDB and
 * its `lance` extension (about 350 MB) first, which took 20 s from cold on a busy 4-CPU
 * container. A SQLite worker, ready in well under a second, has the pool's 20 s. */
export const SQL_DUCKDB_START_MS = 60_000;

/** Who asks, as the views and the answer's header need it. */
export interface SqlCaller {
  viewer: Viewer;
  /** Who the answer says it was answered as. */
  as: string;
  /** `admin`, `service`, `member`, or `local` on a serverless laptop. */
  role: string;
  /** Whose queries count against the per-caller limit: the owner, or for a service that asks
   * `as` someone, the service and that owner together. */
  key: string;
  /** The service that asked `as` this owner, whose `[search.sql.callers]` allowance applies. */
  by?: string;
}

/** A request `sql` cannot run as given (`400 bad_field`, or `bad_query` for the schema's query
 * string): a window or a field it cannot read. */
export class SqlRequestError extends Error {
  readonly code = "bad_field";
  constructor(message: string) {
    super(message);
    this.name = "SqlRequestError";
  }
}

/** Why `as` is refused on a LanceDB index whose sql workers hold its own credential. */
const AS_NEEDS_STORAGE =
  "as needs [search.sql.storage], a read-only credential for the LanceDB index: without one the sql workers hold the index's own, which can write (docs/search.md)";

/** This index cannot answer `sql` (`501 sql_unavailable`). */
export class SqlUnavailable extends Error {
  readonly code = "sql_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "SqlUnavailable";
  }
}

const CODES: Record<SqlErrorKind, string> = {
  refused: "sql_refused",
  bind: "sql_error",
  timeout: "sql_timeout",
  memory: "sql_memory",
  runtime: "sql_runtime",
  unavailable: "sql_unavailable",
  internal: "internal",
};

/** What a caller who does not see everything (a member) is told instead of the worker's own
 * message: a runtime error's can quote a value from any row it was evaluated on, and an internal
 * or unavailable one can name the index's location or the server's folders. Memory gets its own
 * words with its limit (`SqlService.shown`), whatever the engine says, so a misread kind can never
 * carry a value (the review in docs/seshi/session-tools.md, findings 1 and 2). Refusals and bind
 * errors are about the statement's own text, and stay. */
const SCOPED_MESSAGES: Partial<Record<SqlErrorKind, string>> = {
  runtime: "the statement failed while running",
  internal: "the sql worker failed while answering: try again, or ask an admin to run seshi doctor",
  unavailable: "sql cannot answer on this server right now: ask an admin to run seshi doctor",
};

/** A statement `sql` ran and that failed, or that the statement check refused: `code` is the
 * API's (`sql_refused`, `sql_error`, `sql_timeout`, `sql_memory`, `sql_runtime`, or `internal`
 * when the worker failed), `at` where a refusal points. */
export class SqlFailed extends Error {
  readonly code: string;
  constructor(
    readonly kind: SqlErrorKind,
    message: string,
    readonly at?: number,
  ) {
    super(message);
    this.name = "SqlFailed";
    this.code = CODES[kind];
  }
}

/** What a caller with the `sql` scope sees: every session for admins and services (the views
 * then carry only the window), else its own and the org's, as search. */
export function sqlViewerFor(principal: Principal, aliases = new OwnerAliases()): Viewer {
  const own = aliases.storedAs(principal.owner);
  if (!seesEverything(principal)) return memberViewer(own, false);
  return { everything: true, own, canRead: () => true };
}

/** What a member who stores as `own` reads: their own sessions and the org's, or with
 * `ownOnly` their own only. */
function memberViewer(own: readonly string[], ownOnly: boolean): Viewer {
  return {
    everything: false,
    own,
    ...(ownOnly ? { ownOnly } : {}),
    canRead: (session: { owner: string; visibility?: Visibility }) =>
      own.includes(session.owner) || (!ownOnly && (session.visibility ?? "org") === "org"),
  };
}

/** Who a service with `sql` asks to answer as (`as`, `own_only`). */
export interface SqlOnBehalf {
  as: string;
  ownOnly?: boolean;
}

/** The caller of a server request; `onBehalf` for a service that sent `as`, which the route
 * allows only for a service. The views then hold what that owner may read: their own sessions
 * and the org's, or with `ownOnly` their own only. Never more than the service itself reads. */
export function sqlCallerFor(
  principal: Principal,
  aliases = new OwnerAliases(),
  onBehalf?: SqlOnBehalf,
): SqlCaller {
  if (onBehalf !== undefined) {
    const as = aliases.canonical(onBehalf.as);
    return {
      viewer: memberViewer(aliases.storedAs(as), onBehalf.ownOnly === true),
      as,
      role: "member",
      // Not a valid owner id, so never a person's own key: each owner the service asks as has
      // their own allowance.
      key: `${principal.owner} as ${as}`,
      by: principal.owner,
    };
  }
  return {
    viewer: sqlViewerFor(principal, aliases),
    as: principal.owner,
    role: principal.role,
    key: principal.owner,
  };
}

/** Bytes as MiB or GiB, for a message. */
function memoryText(bytes: number): string {
  return bytes >= 1024 ** 3 && bytes % 1024 ** 3 === 0
    ? `${bytes / 1024 ** 3} GiB`
    : `${Math.round(bytes / 1024 ** 2)} MiB`;
}

const AGE = /^(\d+)(ms|s|m|h|d|w)$/;
const AGE_UNITS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: DAY_MS,
  w: 7 * DAY_MS,
};

function instant(value: unknown, name: string, now: number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new SqlRequestError(`${name} must be a string`);
  const age = AGE.exec(value.trim());
  if (age) return now - Number(age[1]) * (AGE_UNITS[age[2] as string] as number);
  const ms = parseTime(value);
  if (ms === undefined) {
    throw new SqlRequestError(
      `${name} must be a date (2026-11-01), a time with its offset (2026-11-01T10:00:00Z) or an age (30d, 12h)`,
    );
  }
  return ms;
}

/** The window a request asks for: the last 30 days by default, never more than 400. */
export function sqlWindow(request: Pick<SqlRequest, "since" | "until">, now: number): SqlWindow {
  const until = instant(request.until, "until", now) ?? now;
  const since = instant(request.since, "since", now) ?? until - SQL_DEFAULT_WINDOW_MS;
  if (since >= until) throw new SqlRequestError("since must be before until");
  if (until - since > SQL_MAX_WINDOW_MS) {
    throw new SqlRequestError("the window is longer than 400 days: narrow since or until");
  }
  return { since, until };
}

function maxRowsOf(value: unknown, cap: number): number {
  if (value === undefined || value === null) return cap;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new SqlRequestError("max_rows must be a whole number of at least 1");
  }
  return Math.min(value, cap);
}

export interface SqlServiceOptions {
  /** The search index the views read; `sqlTables` for a LanceDB index. */
  search: Pick<SearchService, "status"> & Partial<Pick<SearchService, "sqlTables">>;
  settings?: Partial<SqlSettings>;
  /** How to start a worker: `[seshi, "sql-worker"]` from a binary (`scriptWorkerCommand()`
   * when omitted, for tests and `bun run`). */
  command?: readonly string[];
  /** What the workers' environment holds besides `PATH`, `HOME` and `TMPDIR`: on LanceDB, the
   * read-only storage credential (`[search.sql.storage]`) and where DuckDB's extensions are.
   * Never the server's own settings or tokens. */
  workerEnv?: Readonly<Record<string, string>>;
  /** Short-lived storage options minted by the parent before each DuckDB query (delegated
   * `[search.sql.storage]` such as GCP service account impersonation or AWS STS `AssumeRole`). */
  storageOptions?: () => Promise<Record<string, string>>;
  /** The workers hold a LanceDB bucket's own credential, which can write: no read-only one in
   * `[search.sql.storage]`. A statement asked `as` someone is refused then, as members' are. */
  ownCredential?: boolean;
  now?: () => Date;
  log?: (line: string) => void;
}

/** What a query runs against: a SQLite index's file, or a LanceDB index's tables. */
type Target =
  | { engine: "sqlite"; file: string; index: SqlIndexInfo }
  | { engine: "duckdb"; tables: SqlTables; index: SqlIndexInfo };

/** `sql` (docs/seshi/session-tools.md): a statement run by a worker process over the search
 * index, in views built from the caller. On a SQLite index SQLite runs it over the index file;
 * on a LanceDB index DuckDB runs it over the live generation's Lance tables, in a build that
 * carries DuckDB (`provideSql`), and a build without it answers `SqlUnavailable`. The workers
 * start with the first query, or, for DuckDB, when the server starts (`warm`). */
export class SqlService {
  private readonly options: SqlServiceOptions;
  readonly settings: SqlSettings;
  private workers: SqlPool | undefined;
  private closed = false;

  constructor(options: SqlServiceOptions) {
    this.options = options;
    const settings = { ...DEFAULT_SQL_SETTINGS, ...options.settings };
    this.settings = { ...settings, maxRows: Math.min(settings.maxRows, SQL_MAX_ROWS) };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private pool(engine: Target["engine"]): SqlPool {
    if (this.closed) throw new SqlUnavailable("sql is shut down");
    const queriesPerWorker = engine === "duckdb" ? this.settings.queriesPerWorker : 1;
    const workerMemory =
      this.settings.workerMemory ?? defaultWorkerMemory(queriesPerWorker, this.settings.memory);
    this.workers ??= new SqlPool({
      command: this.options.command ?? scriptWorkerCommand(),
      workers: this.settings.workers,
      workerMemory,
      perPrincipal: this.settings.perCaller,
      maxQueue: sqlMaxQueue(this.settings),
      queriesPerWorker,
      graceMs: engine === "duckdb" ? SQL_DUCKDB_GRACE_MS : 0,
      // A DuckDB worker reads a few hundred MB of library and extension as it starts: one at a
      // time, so the first is up as soon as it can be, and the next finds them in the cache.
      ...(engine === "duckdb" ? { startsAtOnce: 1, startMs: SQL_DUCKDB_START_MS } : {}),
      env: {
        ...this.options.workerEnv,
        ...(engine === "duckdb"
          ? // DuckDB's bindings write TIMESTAMPTZ values in the process's time zone; Lance's
            // times are UTC, and so is every answer. A SQLite worker keeps the server's zone
            // ('localtime').
            {
              [SQL_ENGINE_ENV]: "duckdb",
              [SQL_QUERIES_ENV]: String(queriesPerWorker),
              ...(this.settings.shareDatabase !== false
                ? {
                    [SQL_SHARED_ENV]: "1",
                    [SQL_RECYCLE_ENV]: String(Math.floor(workerMemory / 4)),
                  }
                : {}),
              TZ: "UTC",
            }
          : {}),
      },
      ...(this.options.log ? { log: this.options.log } : {}),
    });
    return this.workers;
  }

  /** The index a query reads and what the answer says of it; refuses an index `sql` cannot
   * read. */
  private async target(requireReadySqlite = true): Promise<Target> {
    const status = await this.options.search.status();
    if (status.backend === "lance") {
      if (sqlBackend() === undefined) {
        throw new SqlUnavailable(
          "sql on a LanceDB index needs DuckDB, which only the seshi-server-sql build carries (the -sql image, ghcr.io/dosu-ai/seshi:<version>-sql, or the seshi-server-sql-linux-* archives); this build answers search but not sql",
        );
      }
      if (!status.ready) {
        throw new SearchUnavailable(
          "the search index is being built from the change feed; try again shortly",
        );
      }
      const tables = await this.options.search.sqlTables?.();
      if (tables === undefined) {
        throw new SearchUnavailable(
          "the search index has no live generation yet; try again shortly",
        );
      }
      return {
        engine: "duckdb",
        tables,
        index: {
          backend: "lance",
          dialect: "duckdb",
          ...(status.generation !== undefined ? { generation: status.generation } : {}),
          ...(status.caught_up_at !== undefined ? { updated_at: status.caught_up_at } : {}),
        },
      };
    }
    if (status.location === MEMORY_INDEX) {
      throw new SqlUnavailable(
        'the search index is in memory ([search] path = ":memory:"): sql reads an index file',
      );
    }
    if (requireReadySqlite && !status.ready) {
      throw new SearchUnavailable(
        "the search index is being built from the change feed; try again shortly",
      );
    }
    return {
      engine: "sqlite",
      file: status.location,
      index: {
        backend: "sqlite",
        dialect: "sqlite",
        ...(status.caught_up_at !== undefined ? { updated_at: status.caught_up_at } : {}),
      },
    };
  }

  /** Refuses `as` where the statement check is the only wall: on SQLite (T11), and on a LanceDB
   * bucket whose workers hold the index's own credential. */
  private allowOnBehalf(caller: SqlCaller, target: Target): void {
    if (caller.by === undefined) return;
    if (target.engine === "sqlite") {
      throw new SqlUnavailable(
        "as needs a LanceDB index: on SQLite the statement check is the only wall (docs/seshi/session-tools.md, T11)",
      );
    }
    if (this.options.ownCredential) throw new SqlUnavailable(AS_NEEDS_STORAGE);
  }

  private scope(caller: SqlCaller, window: SqlWindow): SqlScope {
    return {
      as: caller.as,
      role: caller.role,
      ...(caller.by !== undefined ? { by: caller.by } : {}),
      ...(caller.viewer.ownOnly ? { own_only: true } : {}),
      since: new Date(window.since).toISOString(),
      until: new Date(window.until).toISOString(),
    };
  }

  /** Run `asked` as `caller`. Throws `SqlRequestError`, `SqlUnavailable`,
   * `SearchUnavailable` (the index is building), `SqlBusy` and `SqlFailed`, and `SqlCancelled`
   * when `signal` (the HTTP request's) aborts while the statement waits for a worker. */
  async query(caller: SqlCaller, asked: SqlRequest, signal?: AbortSignal): Promise<SqlResult> {
    if (typeof asked?.sql !== "string" || asked.sql.trim() === "") {
      throw new SqlRequestError("sql is required: one SELECT over sessions, events and llm_calls");
    }
    const started = performance.now();
    const now = this.now();
    const window = sqlWindow(asked, now.getTime());
    const maxRows = maxRowsOf(asked.max_rows, this.settings.maxRows);
    const target = await this.target();
    this.allowOnBehalf(caller, target);
    const limits = {
      timeout_ms: this.settings.timeout,
      max_rows: maxRows,
      max_bytes: SQL_MAX_BYTES,
      memory_bytes: this.settings.memory,
    };
    const storage_options =
      target.engine === "duckdb" ? await this.storageOptions(caller) : undefined;
    const request: SqlJob =
      target.engine === "sqlite"
        ? {
            engine: "sqlite",
            setup: { file: target.file, views: sqlViews("sqlite", caller.viewer, window) },
            sql: asked.sql,
            limits,
          }
        : {
            engine: "duckdb",
            setup: {
              tables: target.tables,
              views: sqlViews("duckdb", caller.viewer, window, target.tables),
              ...(storage_options !== undefined ? { storage_options } : {}),
            },
            sql: asked.sql,
            limits: { ...limits, threads: this.settings.threads },
          };
    const { index } = target;
    // The pool first: on the first statement it starts the workers, the server's own work.
    const pool = this.pool(target.engine);
    const server_ms = Math.round(performance.now() - started);
    const allowed = this.allowance(caller.by ?? caller.key);
    let response: Awaited<ReturnType<SqlPool["run"]>>;
    try {
      response = await pool.run(caller.key, request, signal, allowed);
    } catch (err) {
      if (err instanceof SqlBusy) throw this.busy(err, caller);
      throw err;
    }
    if (!response.ok) {
      const { kind, message, at } = response.error;
      const shown = this.shown(caller, response.error);
      if (shown !== message && (kind === "internal" || kind === "unavailable")) {
        this.options.log?.(`sql: ${kind} answering ${caller.as}: ${message}`);
      }
      if (kind === "unavailable") throw new SqlUnavailable(shown);
      throw new SqlFailed(kind, shown, at);
    }
    const truncated_by = response.truncated_by ?? null;
    return {
      now: now.toISOString(),
      scope: this.scope(caller, window),
      index,
      columns: response.columns,
      rows: response.rows,
      truncated: truncated_by !== null,
      truncated_by,
      limits: {
        max_rows: limits.max_rows,
        max_bytes: limits.max_bytes,
        timeout_ms: limits.timeout_ms,
      },
      elapsed_ms: response.elapsed_ms,
      timings: { server_ms, queue_ms: response.queue_ms, ...response.timings },
    };
  }

  /** `busy` again, its message naming the limit that was full and its value. */
  private busy(busy: SqlBusy, caller: SqlCaller): SqlBusy {
    if (busy.reason === "queue") {
      return new SqlBusy(
        `the sql workers are busy, with ${busy.limit} statements waiting, the most the queue holds for the ${this.settings.workers} workers (search.sql.workers): try again shortly`,
        busy.reason,
        busy.limit,
      );
    }
    const owner = caller.by ?? caller.key;
    const setting = Object.hasOwn(this.settings.callers, owner)
      ? `search.sql.callers."${owner}"`
      : "search.sql.per_caller";
    const who = caller.by !== undefined ? `${caller.by} as ${caller.as} has` : "you have";
    return new SqlBusy(
      `${who} ${busy.limit} sql statements running or waiting, the most at once (${setting} = ${busy.limit}): wait for one to finish`,
      busy.reason,
      busy.limit,
    );
  }

  /** What `caller` is told of a worker's failure. Only callers who see everything get the
   * engine's own words for the kinds in `SCOPED_MESSAGES`. A timeout and the watchdog's memory
   * quote no row and get their setting's name; an engine's `memory` gets the statement's own
   * limit, and for anyone else only that, whatever the engine said: a misread kind can never
   * carry a value. */
  private shown(caller: SqlCaller, error: SqlWorkerError): string {
    const { kind, message } = error;
    if (kind === "timeout") {
      return `the query was stopped after ${this.settings.timeout / 1000} s (search.sql.timeout): narrow it, or add LIMIT`;
    }
    if (error.watchdog) return `${message} (search.sql.worker_memory)`;
    if (kind === "memory") {
      const limit = memoryText(this.settings.memory);
      return caller.viewer.everything
        ? `${message} (search.sql.memory = ${limit})`
        : `the statement needed more than ${limit} of memory (search.sql.memory): narrow it, or add LIMIT`;
    }
    return caller.viewer.everything ? message : (SCOPED_MESSAGES[kind] ?? message);
  }

  /** Statements `key` may have running or waiting at once: its own in `callers`, else
   * `perCaller`. */
  private allowance(key: string): number {
    return Object.hasOwn(this.settings.callers, key)
      ? (this.settings.callers[key] as number)
      : this.settings.perCaller;
  }

  /** Delegated storage options for a DuckDB query, minted in this process; undefined without
   * a delegated `[search.sql.storage]`. Bounded by the query's own timeout: a hung IAM or STS
   * endpoint answers `internal` then, not after its own exchanges time out. */
  private async storageOptions(caller: SqlCaller): Promise<Record<string, string> | undefined> {
    const mint = this.options.storageOptions;
    if (mint === undefined) return undefined;
    const timeout = this.settings.timeout;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        mint(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`took longer than ${Math.round(timeout / 100) / 10} s to mint`)),
            timeout,
          );
        }),
      ]);
    } catch (err) {
      const message = `${SQL_STORAGE_FAILURE} could not be minted: ${err instanceof Error ? err.message : String(err)}`;
      const shown = caller.viewer.everything ? message : (SCOPED_MESSAGES.internal ?? message);
      if (shown !== message) this.options.log?.(`sql: internal answering ${caller.as}: ${message}`);
      throw new SqlFailed("internal", shown);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The schema a statement may read, in this index's dialect, for `caller`. */
  async schema(
    caller: SqlCaller,
    request: Pick<SqlRequest, "since" | "until"> = {},
  ): Promise<SqlSchema> {
    const window = sqlWindow(request, this.now().getTime());
    // A laptop can describe its SQLite views before its first index catch-up.
    const target = await this.target(caller.role !== "local");
    this.allowOnBehalf(caller, target);
    const { index } = target;
    const { dialect } = index;
    return {
      dialect,
      hint: SQL_DIALECT_HINT[dialect],
      ddl: sqlSchema(dialect),
      examples: [...SQL_EXAMPLES[dialect]],
      scope: this.scope(caller, window),
      index,
      limits: {
        max_rows: this.settings.maxRows,
        max_bytes: SQL_MAX_BYTES,
        timeout_ms: this.settings.timeout,
        max_sql_bytes: MAX_SQL_BYTES,
      },
    };
  }

  /** Start the workers now, in the background, on a server whose `sql` runs on DuckDB (a
   * LanceDB index, in a build that carries it), instead of with the first query: a DuckDB
   * worker takes seconds to start, and 20 s or more from cold on a busy machine. Nothing
   * waits for them, and a SQLite index's workers (ready in well under a second) still start
   * with the first query. */
  warm(backend: SqlIndexInfo["backend"]): void {
    if (this.closed || backend !== "lance" || sqlBackend() === undefined) return;
    try {
      this.pool("duckdb");
    } catch (err) {
      // The server starts regardless: the first query tries again, and answers what failed.
      this.options.log?.(
        `sql: the workers could not be started: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** The workers, once the first query (or `warm`) started them. */
  status(): SqlPoolStatus | undefined {
    return this.workers?.status();
  }

  async close(): Promise<void> {
    this.closed = true;
    const workers = this.workers;
    this.workers = undefined;
    await workers?.close();
  }
}
