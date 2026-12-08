import { statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  DuckDBArrayType,
  type DuckDBConnection,
  DuckDBInstance,
  DuckDBListType,
  DuckDBMapType,
  DuckDBStructType,
  type DuckDBType,
  DuckDBUnionType,
} from "@duckdb/node-api";
import {
  type DuckdbRequest,
  SQL_DUCKDB_GRACE_MS,
  SQL_QUERIES_ENV,
  SQL_RECYCLE_ENV,
  SQL_SHARED_ENV,
  SQL_STORAGE_FAILURE,
  SQL_VIEW_NAMES,
  type SqlColumnInfo,
  type SqlEngine,
  type SqlErrorKind,
  SqlRefused,
  type SqlWorkerResponse,
  type SqlWorkerTimings,
  sqlString,
} from "@seshi/search";
import { checkDuckdb, SqlUnparsed } from "./check-duckdb";
import { extensionDirectory, SQL_STORAGE_ENV } from "./env";

class QueryFailed extends Error {
  constructor(
    readonly kind: SqlErrorKind,
    message: string,
  ) {
    super(message);
  }
}

/** A statement the pool cancelled: its worker passed `[search.sql] worker_memory`. */
const cancelled = () =>
  new QueryFailed("memory", "the sql worker ran short of memory, and this statement was stopped");

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** DuckDB names an error's type first (`Out of Memory Error: …`, `Conversion Error: …`), so
 * the kind is read from the start of the message alone: a conversion error quotes the value it
 * could not convert, and a value can say "out of memory" (the review in
 * docs/seshi/session-tools.md, finding 1). */
export function runtimeKind(message: string, interrupted: boolean): SqlErrorKind {
  if (interrupted || /^INTERRUPT Error:/.test(message)) return "timeout";
  if (/^Out of Memory Error:/.test(message)) return "memory";
  return "runtime";
}

/** A `prepare` error's kind. Preparing binds the views again, which opens the Lance tables, so
 * an IO error there names the index's location: only the statement's own errors (parsing,
 * binding, a missing name) are `bind`, whose words a member gets (the review in
 * docs/seshi/session-tools.md, finding 2). */
export function prepareKind(message: string): SqlErrorKind {
  if (/^(?:Parser|Binder|Catalog) Error:/.test(message)) return "bind";
  return runtimeKind(message, false);
}

/** Lance storage options that are a credential: with none of them, the secret leaves the
 * credential to the machine (Application Default Credentials, an instance role, IRSA). */
const CREDENTIAL_OPTIONS =
  /^(aws_(access_key_id|secret_access_key|session_token)|azure_storage_(account_key|sas_token)|azure_federated_token_file|google_(service_account_key|storage_token|bearer_token)|bearer_token)$/;

/** Whether `s` holds a control character: none belongs in an option's name. */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** The storage options (from `request.setup.storage_options` or `SESHI_SQL_STORAGE` in the
 * worker's environment), as a `TYPE lance` secret's `STORAGE_OPTIONS` map, which the extension
 * hands to Lance's object store as they are: `PROVIDER config` when they hold a credential, else
 * `credential_chain`, which DuckDB's lance docs ask for on an object store whose credential comes
 * from the machine. Nothing for a folder index (neither set). */
export function storageSecret(
  raw: string | Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const options = typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : raw;
  const entries = Object.entries(options).filter(
    (e): e is [string, string] => typeof e[1] === "string",
  );
  // A value may span lines (a service account key's JSON does), which a SQL string carries as
  // it is; a NUL it cannot. A name is one of Lance's option names, so no control character.
  for (const [k, v] of entries) {
    if (hasControlChar(k)) throw new Error(`a storage option's name contains a control character`);
    if (v.includes("\0")) throw new Error(`storage option "${k}" contains a NUL`);
  }
  const provider = entries.some(([k]) => CREDENTIAL_OPTIONS.test(k))
    ? "config"
    : "credential_chain";
  const keys = entries.map(([k]) => sqlString(k)).join(", ");
  const values = entries.map(([, v]) => sqlString(v)).join(", ");
  return `CREATE OR REPLACE SECRET seshi_index (TYPE lance, PROVIDER ${provider}, STORAGE_OPTIONS map([${keys}]::VARCHAR[], [${values}]::VARCHAR[]))`;
}

/** `message` with each storage option's value (and each line of one) masked, so an error that
 * quotes the CREATE SECRET statement shows no credential. */
export function maskValues(
  message: string,
  raw: string | Readonly<Record<string, string>> | undefined,
): string {
  let options: Record<string, unknown> = {};
  try {
    options = typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : (raw ?? {});
  } catch {
    return "the storage options are not JSON";
  }
  const secrets = Object.values(options)
    .filter((v): v is string => typeof v === "string")
    .flatMap((v) => [v, ...v.split("\n")])
    .filter((v) => v.trim().length >= 4)
    .sort((a, b) => b.length - a.length);
  let out = message;
  for (const value of secrets) out = out.replaceAll(value, "***");
  return out;
}

interface Warm {
  instance: DuckDBInstance;
  connection: DuckDBConnection;
  /** The worker's one database (`SESHI_SQL_SHARED`), locked down once: the statement has only
   * its own connection, closed after it. */
  shared?: Shared;
}

/** The worker's one database (`SESHI_SQL_SHARED`): the connection that opened it, which locks
 * it down, and the statements on it. */
interface Shared {
  warm: Warm;
  users: number;
  /** When it began serving statements (`Date.now()`), for `SHARED_MAX_AGE_MS`. */
  openedAt: number;
  /** The worker's resident memory then: `SESHI_SQL_RECYCLE_BYTES` counts from it. */
  rssAtOpen: number;
  /** The storage credential it was last given, and the write of the next: one at a time, as
   * DuckDB refuses two writes of one secret at once (a catalog write-write conflict). */
  secret?: string;
  giving: Promise<void>;
  /** Its lock-down, done once, by its first statement. */
  locking?: Promise<void>;
  /** `catalogOf` it once locked down: what every statement must leave it with. */
  catalog?: string;
  /** The check that the last statement left the catalog as it was; statements that start
   * after it wait for it. */
  checking?: Promise<void>;
}

/** How long one shared database serves statements before the worker opens another: below the
 * hour a delegated credential lasts, so nothing `lance` keeps on the database outlives the
 * credential it was opened with. */
export const SHARED_MAX_AGE_MS = 30 * 60_000;

/** What a database holds beyond any connection's own temporary objects: its databases,
 * schemas, tables, views, macros, sequences, types and secrets (but the storage credential,
 * which each statement replaces). A statement that changed it (which the statement check should
 * make impossible) gets the database replaced for the statements that start after it; those
 * already running alongside it finish on it. */
const CATALOG = `SELECT coalesce(string_agg(x, ',' ORDER BY x), '') FROM (
  SELECT 'd:' || database_name AS x FROM duckdb_databases() WHERE database_name <> 'temp'
  UNION ALL SELECT 's:' || database_name || '.' || schema_name FROM duckdb_schemas()
    WHERE NOT internal AND database_name <> 'temp'
  UNION ALL SELECT 't:' || database_name || '.' || schema_name || '.' || table_name
    FROM duckdb_tables() WHERE NOT temporary
  UNION ALL SELECT 'v:' || database_name || '.' || schema_name || '.' || view_name
    FROM duckdb_views() WHERE NOT internal AND NOT temporary
  UNION ALL SELECT 'f:' || database_name || '.' || schema_name || '.' || function_name
    FROM duckdb_functions()
    WHERE function_type IN ('macro', 'table_macro') AND NOT internal AND database_name <> 'temp'
  UNION ALL SELECT 'q:' || database_name || '.' || schema_name || '.' || sequence_name
    FROM duckdb_sequences() WHERE NOT temporary
  UNION ALL SELECT 'y:' || database_name || '.' || schema_name || '.' || type_name
    FROM duckdb_types() WHERE NOT internal AND database_name <> 'temp'
  UNION ALL SELECT 'k:' || name || ':' || type || ':' || array_to_string(scope, ' ')
    FROM duckdb_secrets() WHERE name <> 'seshi_index'
)`;

/** A statement's memory and threads, `times` over: the database's own settings. */
async function setLimits(
  connection: DuckDBConnection,
  limits: DuckdbRequest["limits"],
  times: number,
): Promise<void> {
  if (limits.memory_bytes !== undefined && limits.memory_bytes > 0) {
    await connection.run(`SET memory_limit = '${Math.floor(limits.memory_bytes) * times}B'`);
  }
  if (limits.threads !== undefined && limits.threads > 0) {
    await connection.run(`SET threads = ${Math.floor(limits.threads) * times}`);
  }
}

async function catalogOf(instance: DuckDBInstance): Promise<string> {
  const connection = await instance.connect();
  try {
    return String((await connection.runAndReadAll(CATALOG)).getRows()[0]?.[0] ?? "");
  } finally {
    connection.closeSync();
  }
}

/** The lock-down of a database before a caller's statement runs on it. It binds DuckDB's own
 * file system (not lance: the statement check and the credential are its walls). No allowed
 * folder at all, so COPY has nowhere to write. */
async function lockDown(connection: DuckDBConnection): Promise<void> {
  await connection.run("SET allowed_directories = []");
  await connection.run("SET allowed_paths = []");
  await connection.run("SET enable_external_access = false");
  await connection.run("SET lock_configuration = true");
}

/** A value as JSON carries it: integers DuckDB gives as text (`BIGINT`, `HUGEINT`, sums) as
 * numbers when they fit, else text; `DECIMAL` as a number. The same inside lists, arrays,
 * structs, maps and unions, by their child types. */
export function jsonValue(value: unknown, type: DuckDBType): unknown {
  if (value === null || value === undefined) return value;
  if (type instanceof DuckDBListType || type instanceof DuckDBArrayType) {
    return Array.isArray(value) ? value.map((v) => jsonValue(v, type.valueType)) : value;
  }
  if (type instanceof DuckDBMapType) {
    if (!Array.isArray(value)) return value;
    return value.map((entry: { key: unknown; value: unknown }) => ({
      key: jsonValue(entry.key, type.keyType),
      value: jsonValue(entry.value, type.valueType),
    }));
  }
  if (type instanceof DuckDBStructType) {
    if (typeof value !== "object") return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(
      type.entryNames.map((name, i) => [
        name,
        jsonValue(fields[name], type.entryTypes[i] as DuckDBType),
      ]),
    );
  }
  if (type instanceof DuckDBUnionType) {
    const { tag, value: member } = value as { tag: string; value: unknown };
    const i = type.memberTags.indexOf(tag);
    return { tag, value: i < 0 ? member : jsonValue(member, type.memberTypes[i] as DuckDBType) };
  }
  if (typeof value !== "string") return value;
  const id = type.toString();
  if (/^(U?(BIG|HUGE|TINY|SMALL)?INT(EGER)?|DECIMAL.*)$/.test(id)) {
    const n = Number(value);
    if (Number.isFinite(n) && (!/INT/.test(id) || Number.isSafeInteger(n))) return n;
  }
  return value;
}

/** A column's type as the DDL writes it: `JSON` (an alias DuckDB keeps on a `VARCHAR`), and
 * `TIMESTAMPTZ` for `TIMESTAMP WITH TIME ZONE`. */
export function typeName(type: DuckDBType): string {
  if (type.alias) return type.alias.toUpperCase();
  return type.toString().replace(/\bTIMESTAMP WITH TIME ZONE\b/g, "TIMESTAMPTZ");
}

/** How many statements a worker runs at once: `SESHI_SQL_QUERIES` (1 to 16), else 1. */
export function queriesOf(env: NodeJS.ProcessEnv): number {
  const n = Number.parseInt(env[SQL_QUERIES_ENV] ?? "", 10);
  return Number.isSafeInteger(n) && n >= 1 ? Math.min(n, 16) : 1;
}

/** `SESHI_SQL_RECYCLE_BYTES` (a whole number of bytes), else no limit. */
export function recycleBytesOf(env: NodeJS.ProcessEnv): number {
  const n = Number.parseInt(env[SQL_RECYCLE_ENV] ?? "", 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : Infinity;
}

/** Which file a path names, and its size and time: a file replaced or rewritten differs. */
interface FileId {
  path: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  /** Changed by any write or rename, and not settable as mtime is. */
  ctimeMs: number;
}

function fileId(path: string): FileId | undefined {
  try {
    const { dev, ino, size, mtimeMs, ctimeMs } = statSync(path);
    return { path, dev, ino, size, mtimeMs, ctimeMs };
  } catch {
    return undefined;
  }
}

function sameFile(was: FileId): boolean {
  return isDeepStrictEqual(fileId(was.path), was);
}

/** The file `lance` was loaded from in this database, as DuckDB reports it. */
async function loadedFrom(connection: DuckDBConnection): Promise<string | undefined> {
  const reader = await connection.runAndReadAll(
    "SELECT install_path FROM duckdb_extensions() WHERE extension_name = 'lance' AND loaded",
  );
  const path = reader.getRows()[0]?.[0];
  return typeof path === "string" && path !== "" ? path : undefined;
}

/** Each view's name as a word, in any case. */
const VIEW_NAMED: Record<string, RegExp> = Object.fromEntries(
  SQL_VIEW_NAMES.map((name) => [name, new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "i")]),
);

/** The views `sql` names, among `views` (`CREATE TEMP VIEW <name> AS …`): only those are made, so a
 * statement does not pay for opening tables it never reads. A name counts wherever it appears
 * as a word, in any case, so a view is never left out of a statement that reads it; one that is
 * merely mentioned is made all the same. A view whose name cannot be read is always made. */
export function viewsNamed(views: readonly string[], sql: string): string[] {
  return views.filter(
    (view) =>
      !SQL_VIEW_NAMES.some(
        (name) => view.startsWith(`CREATE TEMP VIEW ${name} `) && !VIEW_NAMED[name]?.test(sql),
      ),
  );
}

/** A statement running: its connection, to interrupt it, and why it was, if it was. */
interface Running {
  connection: DuckDBConnection;
  cancelled: boolean;
}

/** DuckDB for `sql` on a LanceDB index (docs/seshi/session-tools.md, "A DuckDB query"), run
 * inside `seshi sql-worker`. A worker runs up to `SESHI_SQL_QUERIES` statements at once.
 *
 * With `SESHI_SQL_SHARED` (the server's default), they share one database, locked down once,
 * each on its own connection with its own TEMP views, so the `lance` extension's cache of
 * table metadata and indexes, which it keeps on the database, outlives a statement. The
 * configuration lock does not stop `CREATE OR REPLACE VIEW` or `DETACH` (the spike), which the
 * statement check refuses: should one get through, the catalog check after each statement
 * replaces the database for the statements that start after it. So does its growing past
 * `SESHI_SQL_RECYCLE_BYTES`, a statement stopped for the worker's memory, a failed lock-down,
 * and `SHARED_MAX_AGE_MS`.
 *
 * Without it, a database serves one statement, with its own `memory_limit`, `threads`, views
 * and lock-down, and the worker keeps that many warm. */
export class DuckdbEngine implements Omit<SqlEngine, "script"> {
  /** Databases warm and waiting for a statement. */
  private readonly ready: Warm[] = [];
  /** Databases being opened. */
  private readonly opening = new Set<Promise<void>>();
  private readonly running = new Map<string, Running>();
  /** Statements cancelled before they had a database: each stops as soon as it gets one. */
  private readonly cancels = new Set<string>();
  /** Statements waiting in `take` for a database. */
  private waiting = 0;
  /** Why the last database could not be made ready (the extension missing): every query is
   * answered `unavailable` with it until one can. */
  private failure: string | undefined;
  private readonly slots: number;
  /** The `lance` extension file a database of this process loaded with its signature checked. */
  private verified: FileId | undefined;
  /** `SESHI_SQL_SHARED`: one database for every statement, each on its own connection. */
  private readonly shareDatabase: boolean;
  /** The shared database, once open, and how many statements are on it. */
  private shared: Shared | undefined;
  /** Shared databases replaced, closed once their last statement is done. */
  private readonly retired = new Set<Shared>();
  /** `SESHI_SQL_RECYCLE_BYTES`: how much the worker's resident memory may grow while the
   * shared database serves it, measured when no statement runs, before it is replaced. */
  private readonly recycleBytes: number;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {
    this.slots = queriesOf(env);
    this.shareDatabase = env[SQL_SHARED_ENV] === "1";
    this.recycleBytes = recycleBytesOf(env);
  }

  /** Have a database warm: the first is waited for, and the rest, up to the worker's
   * statements at once, open after it in the background. Nothing when one is warm already; a
   * failure (the `lance` extension missing) is kept and answered to each query. */
  async warm(): Promise<void> {
    this.fill();
    while (this.ready.length === 0 && this.opening.size > 0) await Promise.race(this.opening);
  }

  /** Open the next database, while there are fewer warm, opening and running than the
   * worker's statements at once. One at a time, each starting the next as it is ready: the
   * first loads DuckDB and `lance` into the process for the rest, and the pool's next worker
   * starting does not share the disk with several loads at once. After a failure, none is
   * opened until a statement asks: it tries once more. */
  private fill(): void {
    if (
      this.failure === undefined &&
      this.opening.size === 0 &&
      (this.shareDatabase
        ? this.shared === undefined && this.ready.length === 0
        : this.ready.length + this.running.size < this.slots)
    ) {
      this.open();
    }
  }

  private open(): void {
    const opening: Promise<void> = this.openWarm().finally(() => {
      this.opening.delete(opening);
      this.fill();
    });
    this.opening.add(opening);
  }

  /** A warm database for one statement: one waiting, else the next one opened. Statements
   * that find none open their own side by side, so a burst does not wait on one open after
   * another. Undefined when none can be opened. */
  private async take(): Promise<Warm | undefined> {
    if (this.shareDatabase) return this.connectShared();
    let opened = false;
    this.waiting++;
    try {
      for (;;) {
        const warm = this.ready.shift();
        if (warm !== undefined) return warm;
        if (!opened && this.opening.size < this.waiting) {
          opened = true;
          this.open();
        } else if (this.opening.size === 0) {
          return undefined;
        }
        await Promise.race(this.opening);
      }
    } finally {
      this.waiting--;
    }
  }

  /** A new connection to the worker's one database, opened (and locked down) on first use.
   * The `lance` extension keeps its cache of table metadata and indexes on the database, so
   * statements after the first find the tables they read already open. */
  private async connectShared(): Promise<Warm | undefined> {
    let opened = false;
    for (;;) {
      const shared = this.shared;
      if (shared === undefined) {
        const warm = this.ready.shift();
        if (warm !== undefined) {
          this.shared = {
            warm,
            users: 0,
            giving: Promise.resolve(),
            openedAt: Date.now(),
            rssAtOpen: process.memoryUsage.rss(),
          };
          continue;
        }
        if (this.opening.size === 0) {
          if (opened) return undefined;
          opened = true;
          this.open();
        }
        await Promise.race(this.opening);
      } else if (shared.checking !== undefined) {
        // The last statement's check first: it may replace the database.
        await shared.checking;
      } else if (Date.now() - shared.openedAt > SHARED_MAX_AGE_MS) {
        this.retire(shared, `it has served for ${SHARED_MAX_AGE_MS / 60_000} minutes`);
      } else {
        shared.users++;
        try {
          return {
            instance: shared.warm.instance,
            connection: await shared.warm.instance.connect(),
            shared,
          };
        } catch (err) {
          this.release(shared, false);
          throw err;
        }
      }
    }
  }

  /** A statement on `shared` is done. The database is replaced (the next statement opens
   * another, and it closes once no statement is on it) when the statement was stopped for the
   * worker's memory, or when, with no statement running, the worker's resident memory has grown
   * past `SESHI_SQL_RECYCLE_BYTES` since it opened. Else its catalog is checked. */
  private release(shared: Shared, memoryCancelled: boolean): void {
    shared.users--;
    if (shared === this.shared) {
      if (memoryCancelled) {
        this.retire(
          shared,
          "a statement was stopped for the worker's memory: its cache goes with it",
        );
        return;
      }
      // Idle, and no replaced database still running: what is resident is the cache's.
      const grown =
        shared.users === 0 && this.retired.size === 0
          ? process.memoryUsage.rss() - shared.rssAtOpen
          : 0;
      if (grown > this.recycleBytes) {
        this.retire(
          shared,
          `${Math.round(grown / 2 ** 20)} MiB more resident than when it opened, past ${Math.round(this.recycleBytes / 2 ** 20)} MiB: its cache goes with it`,
        );
        return;
      }
      // One check at a time: one that starts after a statement ends sees what it left. Off the
      // statement's own time: the answer is on its way while this runs.
      if (shared.catalog !== undefined && shared.checking === undefined) {
        const expected = shared.catalog;
        // A user while it runs: the database is not closed under its connection.
        shared.users++;
        shared.checking = catalogOf(shared.warm.instance)
          .then((catalog) => {
            if (catalog !== expected) this.retire(shared, "a statement changed its catalog");
          })
          .catch((err) => this.retire(shared, `its catalog could not be read: ${messageOf(err)}`))
          .finally(() => {
            shared.checking = undefined;
            shared.users--;
            this.closeIfDone(shared);
          });
      }
    }
    this.closeIfDone(shared);
  }

  /** Give `shared` the storage credential `secret` (`CREATE OR REPLACE SECRET`), after any
   * write already under way, and only if it is not the one it has. */
  private giveSecret(shared: Shared, connection: DuckDBConnection, secret: string): Promise<void> {
    const given = shared.giving.then(async () => {
      if (shared.secret === secret) return;
      shared.secret = undefined;
      await connection.run(secret);
      shared.secret = secret;
    });
    shared.giving = given.catch(() => {});
    return given;
  }

  /** Stop giving statements `shared`: the next opens another database. It closes once the
   * statements on it are done. Logged: the server's log carries a worker's stderr. */
  private retire(shared: Shared, why: string): void {
    if (shared !== this.shared) return;
    process.stderr.write(`replacing the shared database: ${why}\n`);
    this.shared = undefined;
    this.retired.add(shared);
    this.fill();
    this.closeIfDone(shared);
  }

  private closeIfDone(shared: Shared): void {
    if (!this.retired.has(shared) || shared.users > 0) return;
    this.retired.delete(shared);
    shared.warm.connection.closeSync();
    shared.warm.instance.closeSync();
  }

  /** Lock the shared database down, once, before the first statement runs on it: its memory
   * and threads for all the worker's statements at once, then the same lock-down a database
   * of one statement gets. Settings are the database's, not a connection's: none can be set
   * per statement after this. */
  private lockShared(shared: Shared, limits: DuckdbRequest["limits"]): Promise<void> {
    shared.locking ??= (async () => {
      const { connection } = shared.warm;
      await setLimits(connection, limits, this.slots);
      await lockDown(connection);
      shared.catalog = await catalogOf(shared.warm.instance);
    })().catch((err) => {
      // Part of it may have held (the lock among it): the next statement gets another database.
      this.retire(shared, `its lock-down failed: ${messageOf(err)}`);
      throw err;
    });
    return shared.locking;
  }

  /** Interrupt statement `id`: the pool stopped it because the worker passed its memory
   * limit. It answers `memory`. One still waiting for a database stops once it has one; one
   * between DuckDB calls stops before its next. */
  cancel(id: string): void {
    const running = this.running.get(id);
    if (running === undefined) {
      this.cancels.add(id);
      return;
    }
    running.cancelled = true;
    running.connection.interrupt();
  }

  /** Open an in-memory database with autoloading, community and unsigned extensions off, and
   * `lance` loaded from the extension folder; give it the storage credential and UTC. Settings
   * that bound a query (memory, threads) and the lock come per query, after the views. */
  private async openWarm(): Promise<void> {
    let instance: DuckDBInstance | undefined;
    let connection: DuckDBConnection | undefined;
    try {
      // The extension's signature is checked once per process (about 300 ms over its 300 MB):
      // later databases load the same file, already loaded and checked in this process, without
      // checking it again, as long as it is still the same file.
      // The extension folder is trusted as the server's own binary is: this guards against an
      // upgrade in place, not against someone who can write there.
      const was =
        this.verified !== undefined && sameFile(this.verified) ? this.verified : undefined;
      instance = await DuckDBInstance.create(":memory:", {
        extension_directory: extensionDirectory(this.env),
        autoinstall_known_extensions: "false",
        autoload_known_extensions: "false",
        allow_community_extensions: "false",
        allow_unsigned_extensions: was ? "true" : "false",
        // Nothing spills to disk: a query past memory_limit fails instead.
        temp_directory: "",
        // Secrets live in memory only, so a locked-down shared database can still be given one.
        allow_persistent_secrets: "false",
      });
      connection = await instance.connect();
      const loadAt = Date.now();
      try {
        await connection.run("LOAD lance");
      } catch (err) {
        throw new Error(
          `DuckDB's lance extension could not be loaded from ${extensionDirectory(this.env)}: ${messageOf(err)}`,
        );
      }
      // Nothing else this database loads goes unchecked.
      if (was) await connection.run("SET allow_unsigned_extensions = false");
      const loaded = await loadedFrom(connection);
      if (was) {
        if (loaded !== was.path || !sameFile(was)) {
          // Changed under us: this database goes, and another checks the signature again.
          if (this.verified === was) this.verified = undefined;
          connection.closeSync();
          instance.closeSync();
          connection = undefined;
          instance = undefined;
          return this.openWarm();
        }
      } else if (loaded !== undefined) {
        // Recorded only if it was not changed while it loaded: else the file checked might not
        // be the one recorded, and the next database checks again.
        const id = fileId(loaded);
        if (id !== undefined && id.ctimeMs < loadAt) this.verified = id;
      }
      // Lance's times are UTC; TIMESTAMPTZ shows them so. GLOBAL: for every connection a
      // shared database gives its statements, not just this one.
      await connection.run("SET GLOBAL TimeZone = 'UTC'");
      this.ready.push({ instance, connection });
      this.failure = undefined;
    } catch (err) {
      connection?.closeSync();
      instance?.closeSync();
      this.failure = messageOf(err);
    }
  }

  async run(request: DuckdbRequest): Promise<SqlWorkerResponse> {
    const started = performance.now();
    const { id, limits } = request;
    const warmed = await this.take();
    if (warmed === undefined) {
      this.cancels.delete(id);
      return {
        id,
        ok: false,
        error: { kind: "unavailable", message: this.failure ?? "DuckDB could not start" },
      };
    }
    const { instance, connection, shared } = warmed;
    const running: Running = { connection, cancelled: this.cancels.delete(id) };
    this.running.set(id, running);
    // An interrupt stops only a DuckDB call in progress: a cancel that came between calls is
    // honoured at the next of these.
    const stopIfCancelled = () => {
      if (running.cancelled) throw cancelled();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let interrupted = false;
    try {
      stopIfCancelled();
      const options = request.setup.storage_options ?? this.env[SQL_STORAGE_ENV];
      try {
        const secret = storageSecret(options);
        if (secret === undefined) {
          // Nothing to give.
        } else if (shared) {
          await this.giveSecret(shared, connection, secret);
        } else {
          await connection.run(secret);
        }
      } catch (err) {
        // The statement carries the credential: say why with every option's value masked.
        throw new QueryFailed(
          "internal",
          `${SQL_STORAGE_FAILURE} could not be given to DuckDB: ${maskValues(messageOf(err), options)}`,
        );
      }
      if (shared) await this.lockShared(shared, limits);
      else await setLimits(connection, limits, 1);
      for (const view of viewsNamed(request.setup.views, request.sql)) {
        await connection.run(view);
      }
      if (!shared) await lockDown(connection);
      stopIfCancelled();
      const setupAt = performance.now();

      try {
        await checkDuckdb(connection, request.sql);
      } catch (err) {
        if (err instanceof SqlUnparsed) throw new QueryFailed("bind", err.message);
        throw err;
      }
      stopIfCancelled();
      const checkAt = performance.now();
      // prepare() refuses more than one statement, whatever the check said.
      let prepared: Awaited<ReturnType<DuckDBConnection["prepare"]>>;
      try {
        prepared = await connection.prepare(request.sql);
      } catch (err) {
        const message = messageOf(err);
        throw new QueryFailed(prepareKind(message), message);
      }
      stopIfCancelled();
      const prepareAt = performance.now();
      // The statement has its whole timeout to run, unless setup was so slow that would take
      // it past the pool's deadline (the timeout and SQL_DUCKDB_GRACE_MS, from when the pool
      // gave it): then it is stopped a second before that, so the worker is not killed.
      const setup = prepareAt - started;
      timer = setTimeout(
        () => {
          interrupted = true;
          connection.interrupt();
        },
        Math.max(
          0,
          Math.min(limits.timeout_ms, limits.timeout_ms + SQL_DUCKDB_GRACE_MS - 1_000 - setup),
        ),
      );
      const want = Math.floor(limits.max_rows) + 1;
      let reader: Awaited<ReturnType<typeof prepared.streamAndReadUntil>>;
      try {
        reader = await prepared.streamAndReadUntil(want);
      } catch (err) {
        const message = messageOf(err);
        const kind = runtimeKind(message, interrupted);
        if (kind === "timeout") {
          throw new QueryFailed(
            "timeout",
            `the query ran past ${Math.round(limits.timeout_ms / 100) / 10} s: narrow it, or add LIMIT`,
          );
        }
        throw new QueryFailed(kind, message);
      } finally {
        clearTimeout(timer);
      }
      const types = reader.columnTypes();
      const names = reader.columnNames();
      const raw = reader.getRowsJson();
      let truncated = raw.length > limits.max_rows;
      const rows: unknown[][] = [];
      let bytes = 2;
      for (const row of raw.slice(0, limits.max_rows)) {
        const values = row.map((v, i) => jsonValue(v, types[i] as DuckDBType));
        bytes += Buffer.byteLength(JSON.stringify(values), "utf8") + 1;
        if (bytes > limits.max_bytes) {
          truncated = true;
          break;
        }
        rows.push(values);
      }
      reader.closeSync();
      prepared.destroySync();
      const columns: SqlColumnInfo[] = names.map((name, i) => ({
        name,
        type: typeName(types[i] as DuckDBType),
      }));
      const done = performance.now();
      const timings: SqlWorkerTimings = {
        setup_ms: Math.round(setupAt - started),
        check_ms: Math.round(checkAt - setupAt),
        prepare_ms: Math.round(prepareAt - checkAt),
        execute_ms: Math.round(done - prepareAt),
      };
      return {
        id,
        ok: true,
        columns,
        rows,
        truncated,
        elapsed_ms: Math.round(done - started),
        timings,
      };
    } catch (err) {
      if (err instanceof SqlRefused) {
        return {
          id,
          ok: false,
          error: {
            kind: "refused",
            message: err.message,
            ...(err.at !== undefined ? { at: err.at } : {}),
          },
        };
      }
      const failed = running.cancelled ? cancelled() : err;
      if (failed instanceof QueryFailed) {
        return { id, ok: false, error: { kind: failed.kind, message: failed.message } };
      }
      return { id, ok: false, error: { kind: "internal", message: messageOf(err) } };
    } finally {
      clearTimeout(timer);
      this.running.delete(id);
      connection.closeSync();
      if (shared) {
        this.release(shared, running.cancelled);
      } else {
        instance.closeSync();
        // Warm the next while the worker waits (or while its other statements run).
        this.fill();
      }
    }
  }
}
