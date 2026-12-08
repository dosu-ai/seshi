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
  SQL_STORAGE_FAILURE,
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
  return `CREATE SECRET seshi_index (TYPE lance, PROVIDER ${provider}, STORAGE_OPTIONS map([${keys}]::VARCHAR[], [${values}]::VARCHAR[]))`;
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

/** DuckDB for `sql` on a LanceDB index (docs/seshi/session-tools.md, "A DuckDB query"), run
 * inside `seshi sql-worker`. A database serves one query: the configuration lock does not stop
 * `CREATE OR REPLACE VIEW` or `DETACH` (the spike), so none is reused after a caller's
 * statement. */
export class DuckdbEngine implements Omit<SqlEngine, "script"> {
  private warmed: Warm | undefined;
  private warming: Promise<void> | undefined;
  /** Why the last database could not be made ready (the extension missing): every query is
   * answered `unavailable` with it until one can. */
  private failure: string | undefined;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  /** Open an in-memory database with autoloading, community and unsigned extensions off, and
   * `lance` loaded from the extension folder; give it the storage credential and UTC. Settings
   * that bound a query (memory, threads) and the lock come per query, after the views. */
  async warm(): Promise<void> {
    if (this.warmed !== undefined) return;
    if (this.warming !== undefined) return this.warming;
    this.warming = this.openWarm().finally(() => {
      this.warming = undefined;
    });
    return this.warming;
  }

  private async openWarm(): Promise<void> {
    let instance: DuckDBInstance | undefined;
    try {
      instance = await DuckDBInstance.create(":memory:", {
        extension_directory: extensionDirectory(this.env),
        autoinstall_known_extensions: "false",
        autoload_known_extensions: "false",
        allow_community_extensions: "false",
        allow_unsigned_extensions: "false",
        // Nothing spills to disk: a query past memory_limit fails instead.
        temp_directory: "",
      });
      const connection = await instance.connect();
      try {
        await connection.run("LOAD lance");
      } catch (err) {
        throw new Error(
          `DuckDB's lance extension could not be loaded from ${extensionDirectory(this.env)}: ${messageOf(err)}`,
        );
      }
      // Lance's times are UTC; TIMESTAMPTZ shows them so.
      await connection.run("SET TimeZone = 'UTC'");
      this.warmed = { instance, connection };
      this.failure = undefined;
    } catch (err) {
      instance?.closeSync();
      this.failure = messageOf(err);
    }
  }

  async run(request: DuckdbRequest): Promise<SqlWorkerResponse> {
    const started = performance.now();
    const { id, limits } = request;
    await this.warm();
    const warmed = this.warmed;
    this.warmed = undefined;
    if (warmed === undefined) {
      return {
        id,
        ok: false,
        error: { kind: "unavailable", message: this.failure ?? "DuckDB could not start" },
      };
    }
    const { instance, connection } = warmed;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let interrupted = false;
    try {
      const options = request.setup.storage_options ?? this.env[SQL_STORAGE_ENV];
      try {
        const secret = storageSecret(options);
        if (secret !== undefined) await connection.run(secret);
      } catch (err) {
        // The statement carries the credential: say why with every option's value masked.
        throw new QueryFailed(
          "internal",
          `${SQL_STORAGE_FAILURE} could not be given to DuckDB: ${maskValues(messageOf(err), options)}`,
        );
      }
      if (limits.memory_bytes !== undefined && limits.memory_bytes > 0) {
        await connection.run(`SET memory_limit = '${Math.floor(limits.memory_bytes)}B'`);
      }
      if (limits.threads !== undefined && limits.threads > 0) {
        await connection.run(`SET threads = ${Math.floor(limits.threads)}`);
      }
      for (const view of request.setup.views) await connection.run(view);
      // The lock-down binds DuckDB's own file system (not lance: the statement check and the
      // credential are its walls). No allowed folder at all, so COPY has nowhere to write.
      await connection.run("SET allowed_directories = []");
      await connection.run("SET allowed_paths = []");
      await connection.run("SET enable_external_access = false");
      await connection.run("SET lock_configuration = true");
      const setupAt = performance.now();

      try {
        await checkDuckdb(connection, request.sql);
      } catch (err) {
        if (err instanceof SqlUnparsed) throw new QueryFailed("bind", err.message);
        throw err;
      }
      const checkAt = performance.now();
      // prepare() refuses more than one statement, whatever the check said.
      let prepared: Awaited<ReturnType<DuckDBConnection["prepare"]>>;
      try {
        prepared = await connection.prepare(request.sql);
      } catch (err) {
        const message = messageOf(err);
        throw new QueryFailed(prepareKind(message), message);
      }
      const prepareAt = performance.now();
      timer = setTimeout(() => {
        interrupted = true;
        connection.interrupt();
      }, limits.timeout_ms);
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
      if (err instanceof QueryFailed) {
        return { id, ok: false, error: { kind: err.kind, message: err.message } };
      }
      return { id, ok: false, error: { kind: "internal", message: messageOf(err) } };
    } finally {
      clearTimeout(timer);
      connection.closeSync();
      instance.closeSync();
    }
  }
}
