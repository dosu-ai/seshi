/** The search index on LanceDB (F10.6 to F10.12): one index for every API instance, in a folder
 * or a bucket, written by one indexer. docs/seshi/lancedb-search.md is the design. Imported only
 * through `lanceIndex()` (index.ts), so LanceDB stays off every other path. */
import {
  BooleanQuery,
  type Connection,
  connect,
  type FullTextQuery,
  Index,
  MatchQuery,
  makeArrowTable,
  Occur,
  Operator,
  PhraseQuery,
  Session,
  type Table,
} from "@lancedb/lancedb";
import type { ChangeEntry, EventRole, Labels, Visibility } from "@seshi/model";
import {
  type BackendHit,
  type BackendMatch,
  type BackendQuery,
  type BackendResults,
  type CommitResult,
  excerpt,
  type FeedPosition,
  type FeedRow,
  type IndexedLlmCall,
  type IndexedSession,
  type IndexOptions,
  type IndexState,
  type IndexStore,
  IndexUnavailable,
  indexText,
  type LanceSettings,
  maxCharsOf,
  type PageCommit,
  type ScrubFailure,
  SearchQueryError,
  type SessionListPage,
  type SessionListQuery,
  type SessionUpdate,
  type SqlTables,
} from "@seshi/search";
import { changeStamp } from "@seshi/store";
import {
  Table as ArrowTable,
  Bool,
  Field,
  Float64,
  Int32,
  Int64,
  List,
  RecordBatch,
  Schema,
  TimestampMillisecond,
  Utf8,
} from "apache-arrow";
import {
  compileMatch,
  type FtsQuery,
  filterSql,
  ftsColumns,
  matchesTree,
  needsCheck,
  prefixesOf,
  sessionsSql,
  sqlList,
  sqlString,
  sqlTime,
} from "./query";
import { releaseFreedMemory } from "./trim";

/** The layout of the tables and `meta`: an index written under another is rebuilt beside it. 2:
 * events' `seq`, `tool_call_id`, `ok` and `chars`, sessions' `event_count`, `llm_calls`, and
 * the role in an event's `id`. 3: `llm_calls`' `cost_usd`. 4: `llm_calls`'
 * `cache_creation_1h_input_tokens`. */
export const LANCE_SCHEMA = "seshi/search-lance/4";

/** The steps of `commit()`, in order: what a crash test fails before. */
export const COMMIT_STEPS = [
  "events",
  "llm_calls",
  "delete",
  "scrub_due",
  "sessions",
  "changes",
  "seen",
  "cursor",
] as const;
export type CommitStep = (typeof COMMIT_STEPS)[number];

/** The steps of a scrub's copy of one table: what a failure test fails before. */
export type ScrubStep = "copy" | "index" | "switch" | "switched";

/** A running scrub: the beat that marks it alive, and throws once its signal aborts. */
interface ScrubRun {
  beat: () => Promise<void>;
}

export interface LanceIndexOptions extends LanceSettings {
  /** How long a replaced table or generation is kept for readers still on it, in ms (15
   * minutes). `optimize()` keeps a table version as long after it stopped being current. */
  grace?: number;
  /** While a generation is being built, `optimize()` its tables after this many rows are
   * committed (100,000), so their scalar indexes keep up. */
  buildOptimizeRows?: number;
  /** While a generation is being built, the indexer gathers one owner's feed pages into
   * commits of about this many records (50,000), instead of one commit per page. */
  buildBatchRecords?: number;
  /** A scrub builds its copy's scalar indexes over this many rows, then extends them by this
   * many at a time (1,000,000), so no index build sorts the whole table. */
  scrubPartRows?: number;
  /** A commit writes events and model calls by `mergeInsert`s of at most this many rows
   * (`MERGE_ROWS`) and about `mergeBytes` bytes (`MERGE_BYTES`), so one page of long sessions
   * never needs more of LanceDB's memory pool than it has. */
  mergeRows?: number;
  mergeBytes?: number;
  now?: () => number;
  /** Tests only: called before each step of `commit()`; a throw is a crash there. */
  beforeStep?: (step: CommitStep) => void | Promise<void>;
  /** Tests only: called before each step of a scrub's copy of a table; a throw fails it there. */
  beforeScrubStep?: (step: ScrubStep, table: string) => void | Promise<void>;
}

/** `meta` keys a process that does not write the index (the CLI) sets for the worker, which
 * acts on them in `maintain()`: there is only ever one writer (F10.8). */
const REBUILD_REQUESTED = "rebuild_requested";
const SCRUB_REQUESTED = "scrub_requested";
/** Set while a scrub runs, with a beat it moves on as it goes. Still set at the start of a
 * pass with a beat `SCRUB_STALE` old, it stopped part-way; with a newer beat it is another
 * worker's, which a rolling deploy runs beside this one for a while. */
const SCRUB_STARTED = "scrub_started_at";
const SCRUB_BEAT = "scrub_beat_at";
/** The `scrub_requested` a scrub started with ("" for none): a request other than it is new. */
const SCRUB_TRIED = "scrub_tried_request";
/** The last failure, its message, and how many in a row: cleared by a scrub that finishes. */
const SCRUB_FAILED = "scrub_failed_at";
const SCRUB_ERROR = "scrub_error";
const SCRUB_FAILURES = "scrub_failures";
/** Every key a scrub keeps while it runs or after it fails, cleared by one that finishes. */
const SCRUB_KEYS = [
  SCRUB_STARTED,
  SCRUB_BEAT,
  SCRUB_TRIED,
  SCRUB_FAILED,
  SCRUB_ERROR,
  SCRUB_FAILURES,
];

/** A generation's tables' versions by table name, as `meta` keeps them (`<gen>.optimized_versions`
 * = `sessions:7,events_k3x9:13,…`): keyed by name, so a table a scrub replaces starts again from
 * its copy's version rather than being compared with the one it replaced. */
type Versions = Map<string, number>;

function formatVersions(versions: Versions): string {
  return [...versions].map(([name, version]) => `${name}:${version}`).join(",");
}

/** What `formatVersions` wrote. Also reads the legacy positional list written before tables were
 * named in it when `fallbackNames` is given, so an upgraded index still counts commits before
 * `optimizeEvery` elapses. Callers pass canonical logical table names (`kinds`) so a positional
 * entry never maps onto a scrubbed `<kind>_<suffix>` replacement table. */
function parseVersions(text: string | undefined, fallbackNames?: readonly string[]): Versions {
  const out: Versions = new Map();
  if (!text) return out;
  const parts = text.split(",");
  if (
    fallbackNames &&
    parts.length === fallbackNames.length &&
    parts.every((p) => /^\d+$/.test(p))
  ) {
    for (let i = 0; i < parts.length; i++) {
      out.set(fallbackNames[i] as string, Number(parts[i]));
    }
    return out;
  }
  for (const part of parts) {
    const at = part.lastIndexOf(":");
    const version = Number(part.slice(at + 1));
    if (at > 0 && Number.isInteger(version)) out.set(part.slice(0, at), version);
  }
  return out;
}

/** Whether `a` and `b` hold the exact same table versions. */
function sameVersions(a: Versions, b: Versions): boolean {
  if (a.size !== b.size) return false;
  for (const [name, version] of b) {
    if (a.get(name) !== version) return false;
  }
  return true;
}

/** `table`'s latest version, with whatever another process committed within
 * `readConsistency`: the handle shows it from now on too. */
async function latestVersion(table: Table): Promise<number> {
  await table.checkoutLatest();
  return table.version();
}

/** Keep only baseline entries that match a current physical table and are not ahead of its
 * current version: a legacy positional entry from before a 0.36.1 scrub (or any impossible
 * version ahead of `current`) cannot be tied to the current table and is dropped so a fresh
 * baseline can be established. */
function validBaseline(baseline: Versions, current: Versions): Versions {
  const out: Versions = new Map();
  for (const [name, version] of current) {
    const from = baseline.get(name);
    if (from !== undefined && from <= version) out.set(name, from);
  }
  return out;
}

/** `optimize()`'s `cleanupOlderThan` that keeps every version current at any time since
 * `cutoff`. LanceDB 0.41.0 removes each version committed before the date it is given, by when
 * it was committed, not when it stopped being current: `now - grace` itself would remove the
 * version a reader opened a moment ago if it was committed more than `grace` ago. This keeps the
 * newest version committed at or before `cutoff`, and every one after. Its timestamp is in whole
 * milliseconds and the version's own is finer, so the version is not before it. */
async function pruneCutoff(table: Table, cutoff: number): Promise<Date> {
  let keepFrom = 0;
  for (const { timestamp } of await table.listVersions()) {
    const at = timestamp.getTime();
    if (at <= cutoff && at > keepFrom) keepFrom = at;
  }
  return new Date(keepFrom);
}

/** `cleanupOlderThan` that removes no version: none was committed before 1970. Without one,
 * LanceDB removes those over 7 days old. */
const KEEP_EVERY_VERSION = new Date(0);

/** The most versions any table has advanced past its baseline (Lance table versions, not
 * pages: committing a page of new or replaced sessions adds 2 to `events`, 1 for continuations).
 * A table with no baseline counts 0. */
function mostAdvanced(baseline: Versions, current: Versions): number {
  let most = 0;
  for (const [name, version] of current) {
    const from = baseline.get(name);
    if (from !== undefined) most = Math.max(most, version - from);
  }
  return most;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** High enough that a busy pass (10 pages add 20 versions to `events`) never compacts every
 * changed table on its own: the `optimizeRows` trigger keeps search fresh between passes. */
const DEFAULT_OPTIMIZE_COMMITS = 64;
const DEFAULT_OPTIMIZE_ROWS = 10_000;
/** A compaction between the pages of a pass waits this many times as long as the last
 * compaction took, from when that one ended. Every `optimize()` rewrites the indexes of
 * `events` whole, however few rows are new. On a bucket that takes as long as indexing a page
 * or two. A pass that is still reading is behind its feed, so compacting at every
 * `optimizeRows` would put it further behind. The wait spaces those compactions out. It is not
 * a limit on their share of a pass: the first one of a pass does not wait, and neither do the
 * ones at a pass's end and at its budget. */
const MID_PASS_REST = 3;
/** How many rows a search scans when a full-text index it reads is missing, or behind while
 * the worker's count (`text_idx`) is not, with `scanRows` unset. A missing index leaves the
 * whole table to scan, not a tail: an index of a format this seshi cannot read (a rolling
 * deploy, a rollback) leaves a small table searchable rather than `IndexUnavailable`. One that
 * LanceDB skips leaves a tail no compaction is coming for. It is `scanRows`'s default from
 * before that followed `optimizeRows`. */
const MISSING_INDEX_SCAN_ROWS = 20_000;
/** A reader says each thing about how its searches read unindexed rows at most this often. */
const SCAN_LOG_EVERY = MINUTE;
/** The first wait after an optimize of `events` that made no headway while searches read the
 * index alone (`stuck`). It doubles with each such optimize in a row, up to `optimizeEvery`. */
const STUCK_RETRY = MINUTE;
const SKIP_LOG_EVERY = 5 * MINUTE;
/** How often a pass that committed nothing still writes `caught_up_at`, the counts and
 * `feed_through` to `meta`. Each write is a version of `meta`, and an idle worker passes every
 * `search.interval` (15 s): writing on every pass made 5,760 versions a day. Readers in other
 * processes see `caught_up_at` this much older at most while nothing changes; `seshi doctor`
 * warns only once it is 15 minutes old. */
const IDLE_META_EVERY = 5 * MINUTE;
/** An optimize of `events` (`table`) to try again: `tries` in a row have failed or made no
 * headway, the last one ended `at`, and the next is due `wait` ms after it. */
interface Stuck {
  table: string;
  tries: number;
  at: number;
  wait: number;
  threw?: boolean;
  deferred?: boolean;
}

/** `meta` is compacted, and the versions no reader can hold removed, once it has been written
 * this many times since it last was, whatever the other tables do. Removing a version costs
 * about 22 ms and 3 requests, so a backlog of 900 stalled the worker for 34 s on S3. */
const META_OPTIMIZE_WRITES = 100;
/** `meta`'s version after its last compaction. A worker that opens the index counts the writes
 * since from it, so one that runs a pass and exits (`seshi sync search` under cron), or restarts
 * often, still compacts `meta` once it is due. */
const META_OPTIMIZED_VERSION = "meta_optimized_version";
const FULL_OPTIMIZE_PENDING = "full_optimize_pending";
type CompactTrigger = "time" | "commits" | "rows" | "build";
type CompactScope = "all" | "changed" | "events";
/** Rows copied per `add()` in a scrub. */
const COPY_BATCH = 50_000;
/** A scrub indexes its copy of a table in parts of this many rows (1,000,000): see
 * `copyTable()`. */
const SCRUB_PART_ROWS = 1_000_000;
/** Rows one `mergeInsert` of a commit writes at most. Its hash join holds its whole input in
 * LanceDB's memory pool (150 MB a core unless LANCE_MEM_POOL_SIZE says otherwise): a backfill
 * page of 48 sessions of 12,000 events each asked for 628 MB in a 600 MB pool, failed
 * (`Resources exhausted`), and was read and failed again on every pass. */
const MERGE_ROWS = 10_000;
/** About how many bytes one `mergeInsert` of a commit writes at most (`rowBytes`), as well as
 * `MERGE_ROWS`: the memory its hash join takes follows the bytes, so large events take more,
 * smaller merges. 16 MiB is a tenth of one core's pool. */
const MERGE_BYTES = 16 * 1024 * 1024;
/** The bytes of rows the indexer gathers into one commit (`LanceIndexOptions.batchBytes`). */
const BATCH_BYTES = 32 * 1024 * 1024;
/** What a row costs besides its strings, as `rowBytes` counts it. */
const ROW_OVERHEAD = 64;

/** About how many bytes `row` takes in a merge: its strings in UTF-8, 8 for each other value,
 * and `ROW_OVERHEAD`. */
function rowBytes(row: Record<string, unknown>): number {
  let bytes = ROW_OVERHEAD;
  for (const value of Object.values(row)) {
    if (typeof value === "string") bytes += Buffer.byteLength(value);
    else if (Array.isArray(value)) {
      for (const v of value) bytes += typeof v === "string" ? Buffer.byteLength(v) : 8;
    } else bytes += 8;
  }
  return bytes;
}

/** `rows` in order, in slices of at most `size` rows and, past the first row of each, `bytes`
 * bytes (`rowBytes`). */
function slices<T extends Record<string, unknown>>(
  rows: readonly T[],
  size: number,
  bytes = Number.POSITIVE_INFINITY,
): T[][] {
  const out: T[][] = [];
  let slice: T[] = [];
  let held = 0;
  for (const row of rows) {
    const cost = rowBytes(row);
    if (slice.length > 0 && (slice.length >= size || held + cost > bytes)) {
      out.push(slice);
      slice = [];
      held = 0;
    }
    slice.push(row);
    held += cost;
  }
  if (slice.length > 0) out.push(slice);
  return out;
}
/** A failed scrub is tried again an hour later, then two, four, and so on, at most a day apart:
 * meanwhile each pass indexes and runs `optimize()` as usual. */
const SCRUB_RETRY = HOUR;
const SCRUB_RETRY_MAX = DAY;
/** A running scrub moves its beat on at most this often, and one whose beat is older than
 * `SCRUB_STALE` stopped: longer than any one step, the full-text index of `events` at 10M
 * records included (about 2 minutes). */
const SCRUB_BEAT_EVERY = MINUTE;
const SCRUB_STALE = 30 * MINUTE;

/** A scrub stopped by its signal: not a failure. */
class ScrubAborted extends Error {}
/** Recent searches that reach the cap run again in these windows (days back from now). */
const RECENT_WINDOWS = [1, 7, 30];

const str = (name: string, nullable = false) => new Field(name, new Utf8(), nullable);
const strList = (name: string) =>
  new Field(name, new List(new Field("item", new Utf8(), true)), false);
const ms = (name: string, nullable = false) =>
  new Field(name, new TimestampMillisecond(), nullable);
const i64 = (name: string, nullable = false) => new Field(name, new Int64(), nullable);
const i32 = (name: string) => new Field(name, new Int32(), false);

type Kind = "events" | "sessions" | "llm_calls" | "cursors" | "seen" | "changes";
/** The tables holding session text and metadata, which a scrub always rewrites. */
const TEXT_KINDS: ReadonlySet<Kind> = new Set(["events", "sessions", "llm_calls"]);
const KINDS: readonly Kind[] = ["events", "sessions", "llm_calls", "cursors", "seen", "changes"];

/** The counts of `llm_calls`, after its keys and labels: Int64, nullable. */
const CALL_COUNTS = [
  "duration_ms",
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "cache_creation_1h_input_tokens",
  "reasoning_tokens",
  "total_tokens",
] as const satisfies readonly (keyof IndexedLlmCall)[];
/** A scrub's copy of a table: `<kind>_<suffix>`. */
const COPY_NAME = /^(events|sessions|llm_calls|cursors|seen|changes)_[a-z0-9]+$/;

const SCHEMAS: Record<Kind | "meta", Schema> = {
  events: new Schema([
    str("id"),
    str("owner"),
    str("archive_id"),
    str("content_hash"),
    i32("event_index"),
    i32("seq"),
    str("role"),
    str("tool_name", true),
    str("tool_call_id", true),
    new Field("ok", new Bool(), true),
    ms("ts", true),
    i32("chars"),
    str("text"),
    str("text_prefix"),
    str("format"),
    str("origin_agent", true),
    str("repo", true),
    str("branch", true),
    str("harness", true),
    str("agent_version", true),
    str("source_id", true),
    strList("models"),
    strList("labels"),
    str("visibility"),
    ms("session_updated"),
  ]),
  sessions: new Schema([
    str("id"),
    str("owner"),
    str("archive_id"),
    str("format"),
    str("session_id"),
    str("origin_agent", true),
    str("native_session_id", true),
    str("project", true),
    str("branch", true),
    str("repo", true),
    str("harness", true),
    str("agent_version", true),
    str("source_id", true),
    str("visibility"),
    strList("models"),
    str("labels", true),
    ms("started_at", true),
    ms("ended_at", true),
    str("updated_at"),
    i64("updated_ms"),
    strList("traces"),
    i32("event_count"),
    i64("read_at"),
    new Field("removed", new Bool(), false),
  ]),
  llm_calls: new Schema([
    str("id"),
    str("owner"),
    str("archive_id"),
    str("content_hash"),
    str("call_id"),
    str("model", true),
    str("provider", true),
    ms("started_at", true),
    ms("ended_at", true),
    ...CALL_COUNTS.map((c) => i64(c, true)),
    new Field("cost_usd", new Float64(), true),
    str("stop_reason", true),
    str("error", true),
  ]),
  cursors: new Schema([str("owner"), str("cursor")]),
  seen: new Schema([str("owner"), str("key"), i64("at")]),
  changes: new Schema([str("stamp"), str("owner"), str("name"), str("entry")]),
  meta: new Schema([str("key"), str("value")]),
};

/** The full-text indexes, built once a generation has caught up (and on a scrub's copy). An
 * `Index` is used up by the `createIndex` it is given, so each is made afresh. */
const TEXT_INDEXES: Partial<Record<Kind, [string, () => Index][]>> = {
  events: [
    [
      "text",
      () =>
        Index.fts({
          baseTokenizer: "simple",
          lowercase: true,
          asciiFolding: true,
          stem: false,
          removeStopWords: false,
          // Phrases need positions; 0.41.0 does not default to them.
          withPosition: true,
        }),
    ],
    [
      "text_prefix",
      () =>
        Index.fts({
          baseTokenizer: "simple",
          lowercase: true,
          asciiFolding: true,
          stem: false,
          removeStopWords: false,
          withPosition: false,
        }),
    ],
  ],
};

/** The scalar indexes, made with each table: `mergeInsert` and lookups use them. */
const SCALAR_INDEXES: Record<Kind, [string, () => Index][]> = {
  events: [
    ["id", Index.btree],
    ["owner", Index.btree],
    ["archive_id", Index.btree],
    ["session_updated", Index.btree],
    ["visibility", Index.bitmap],
    ["role", Index.bitmap],
    ["format", Index.bitmap],
    ["models", Index.labelList],
    ["labels", Index.labelList],
  ],
  sessions: [["id", Index.btree]],
  llm_calls: [
    ["id", Index.btree],
    ["archive_id", Index.btree],
    ["model", Index.bitmap],
  ],
  cursors: [],
  seen: [["key", Index.btree]],
  changes: [["stamp", Index.btree]],
};

/** What a generation was built for: one built for another is rebuilt. */
interface GenConfig {
  schema: string;
  events: string;
  /** Each role's cap; absent before schema 2. */
  max_chars?: string;
  scope?: string;
  feed?: boolean;
  /** Absent when prefix indexing is enabled (the default); false when disabled. */
  prefix?: boolean;
}

function configOf(options: IndexOptions, prefix: boolean): GenConfig {
  return {
    schema: LANCE_SCHEMA,
    events: JSON.stringify([...options.events].sort()),
    max_chars: JSON.stringify(maxCharsOf(options)),
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    ...(options.feed ? { feed: true } : {}),
    ...(!prefix ? { prefix: false } : {}),
  };
}

function sameConfig(a: string | undefined, b: GenConfig): boolean {
  return a === JSON.stringify(b);
}

/** Whether a generation built under `held` holds something `wanted` leaves out, so it must stop
 * answering at once (as SQLite wipes its file), not only once a rebuild catches up: a role no
 * longer indexed, or another scope (F11.9). */
function narrows(held: GenConfig, wanted: GenConfig): boolean {
  const roles = new Set(JSON.parse(wanted.events) as string[]);
  return (
    held.scope !== wanted.scope ||
    (JSON.parse(held.events) as string[]).some((role) => !roles.has(role))
  );
}

/** `meta`'s keys. Those of one generation are `<gen>.<key>`. */
type Meta = Map<string, string>;
const gk = (gen: string, key: string) => `${gen}.${key}`;

interface Trash {
  gen: string;
  /** One table of the generation; the whole generation when absent. */
  table?: string;
  at: number;
}

function trashed(meta: Map<string, string>): Trash[] {
  return JSON.parse(meta.get("trash") ?? "[]") as Trash[];
}

/** The last scrub failure `meta` records, and when the scrub is tried again. */
function scrubFailure(meta: Meta): ScrubFailure | undefined {
  // "" once a scrub finished, until the keys are deleted.
  const at = meta.get(SCRUB_FAILED);
  if (!at) return undefined;
  const failures = Math.max(1, Number(meta.get(SCRUB_FAILURES) ?? 1) || 1);
  const wait = Math.min(SCRUB_RETRY * 2 ** Math.min(failures - 1, 20), SCRUB_RETRY_MAX);
  const due = meta.get("scrub_due");
  return {
    at,
    error: meta.get(SCRUB_ERROR) ?? "",
    failures,
    retry_at: new Date((Date.parse(at) || 0) + wait).toISOString(),
    ...(due !== undefined ? { due_since: due } : {}),
  };
}

/** A failure's message as `meta` keeps it: its first line, cut short. */
function failureMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const line = text.split("\n")[0]?.trim() ?? "";
  return line.length > 400 ? `${line.slice(0, 399)}…` : line;
}

function newGeneration(): string {
  return `g${Date.now().toString(36)}${crypto.randomUUID().slice(0, 8)}`;
}

/** `<uri>/<part>`, for a folder or a bucket URI. */
function under(uri: string, part: string): string {
  return `${uri.replace(/\/+$/, "")}/${part}`;
}

function num(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : Number(value);
}

function optional(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function list(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.map(String);
  // An Arrow list vector.
  return [...(value as Iterable<unknown>)].map(String);
}

interface SessionRow {
  id: string;
  owner: string;
  archive_id: string;
  format: string;
  session_id: string;
  origin_agent: string | null;
  native_session_id: string | null;
  project: string | null;
  branch: string | null;
  repo: string | null;
  harness: string | null;
  agent_version: string | null;
  source_id: string | null;
  visibility: string;
  models: string[];
  labels: string | null;
  started_at: Date | null;
  ended_at: Date | null;
  updated_at: string;
  updated_ms: bigint;
  traces: string[];
  event_count: number;
  read_at: bigint;
  removed: boolean;
}

/** A sessions row as read, normalized. */
interface HeldSession {
  row: SessionRow;
  session: IndexedSession;
  readAt: number;
  removed: boolean;
}

function heldOf(raw: Record<string, unknown>): HeldSession {
  const models = list(raw.models);
  const traces = list(raw.traces);
  const labels = optional(raw.labels);
  const started = raw.started_at === null ? undefined : num(raw.started_at);
  const ended = raw.ended_at === null ? undefined : num(raw.ended_at);
  const pick = (key: string) => optional(raw[key]);
  const session: IndexedSession = {
    owner: String(raw.owner),
    archive_id: String(raw.archive_id),
    format: String(raw.format),
    session_id: String(raw.session_id),
    ...(pick("origin_agent") !== undefined ? { origin_agent: pick("origin_agent") } : {}),
    ...(pick("native_session_id") !== undefined
      ? { native_session_id: pick("native_session_id") }
      : {}),
    ...(pick("project") !== undefined ? { project: pick("project") } : {}),
    ...(pick("branch") !== undefined ? { branch: pick("branch") } : {}),
    ...(pick("repo") !== undefined ? { repo: pick("repo") } : {}),
    ...(pick("harness") !== undefined ? { harness: pick("harness") } : {}),
    ...(pick("agent_version") !== undefined ? { agent_version: pick("agent_version") } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(labels !== undefined ? { labels: JSON.parse(labels) as Labels } : {}),
    ...(pick("source_id") !== undefined ? { source_id: pick("source_id") } : {}),
    visibility: String(raw.visibility) as Visibility,
    ...(started !== undefined ? { started_at: started } : {}),
    ...(ended !== undefined ? { ended_at: ended } : {}),
    updated_at: String(raw.updated_at),
    traces,
    event_count: num(raw.event_count ?? 0),
  } as IndexedSession;
  const row = {
    ...(raw as unknown as SessionRow),
    models,
    traces,
    labels: labels ?? null,
    started_at: started === undefined ? null : new Date(started),
    ended_at: ended === undefined ? null : new Date(ended),
    event_count: num(raw.event_count ?? 0),
    read_at: BigInt(num(raw.read_at)),
    updated_ms: BigInt(num(raw.updated_ms)),
  };
  return { row, session, readAt: num(raw.read_at), removed: Boolean(raw.removed) };
}

function sessionRow(s: IndexedSession, readAt: number): SessionRow {
  return {
    id: `${s.owner}/${s.archive_id}`,
    owner: s.owner,
    archive_id: s.archive_id,
    format: s.format,
    session_id: s.session_id,
    origin_agent: s.origin_agent ?? null,
    native_session_id: s.native_session_id ?? null,
    project: s.project ?? null,
    branch: s.branch ?? null,
    repo: s.repo ?? null,
    harness: s.harness ?? null,
    agent_version: s.agent_version ?? null,
    source_id: s.source_id ?? null,
    visibility: s.visibility,
    models: s.models ?? [],
    labels: s.labels && Object.keys(s.labels).length > 0 ? JSON.stringify(s.labels) : null,
    started_at: s.started_at === undefined ? null : new Date(s.started_at),
    ended_at: s.ended_at === undefined ? null : new Date(s.ended_at),
    updated_at: s.updated_at,
    updated_ms: BigInt(Date.parse(s.updated_at) || 0),
    traces: [...s.traces],
    event_count: s.event_count,
    read_at: BigInt(readAt),
    removed: false,
  };
}

/** The session fields copied onto each of its `events` rows. */
function copied(s: IndexedSession): Record<string, unknown> {
  return {
    format: s.format,
    origin_agent: s.origin_agent ?? null,
    repo: s.repo ?? null,
    branch: s.branch ?? null,
    harness: s.harness ?? null,
    agent_version: s.agent_version ?? null,
    source_id: s.source_id ?? null,
    models: s.models ?? [],
    labels: Object.entries(s.labels ?? {}).map(([k, v]) => `${k}=${v}`),
    visibility: s.visibility,
    session_updated: new Date(Date.parse(s.updated_at) || 0),
  };
}

/** Whether rows copied from `before` must be written again for `after`. `session_updated` is
 * left out: it moves with every continuation, and rewriting a long session's rows on each would
 * cost more than an older value on its earlier rows (it only orders recent searches). */
function copiedChanged(before: IndexedSession, after: IndexedSession): boolean {
  const a = copied(before);
  const b = copied(after);
  delete a.session_updated;
  delete b.session_updated;
  return JSON.stringify(a) !== JSON.stringify(b);
}

function toFts(q: FtsQuery): FullTextQuery {
  if ("match" in q) {
    return new MatchQuery(q.match, q.column, q.and ? { operator: Operator.And } : undefined);
  }
  if ("phrase" in q) return new PhraseQuery(q.phrase, q.column);
  const occur = { must: Occur.Must, should: Occur.Should, must_not: Occur.MustNot } as const;
  return new BooleanQuery(q.bool.map(([o, sub]) => [occur[o], toFts(sub)]));
}

interface Group {
  key: string;
  best: number;
  hits: number;
  updated: number;
  /** The best records, by score. A `_rowid` addresses a row of the one version of `events` the
   * search pinned, and of no other: compaction moves rows. */
  top: Top[];
}

interface Top {
  rowId: bigint;
  score: number;
}

/** Best score first; equal scores by row id, so one version of `events` always picks and shows
 * the same records. */
function byScore(a: Top, b: Top): number {
  return b.score - a.score || (a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0);
}

/** The rows outside an index (`numUnindexedRows`), or `undefined` when LanceDB does not list the
 * index: it drops one whose format version it does not support. */
type Tail = number | undefined;

/** One version of a generation's `events`, for the searches that read it. `table` is a handle of
 * its own, checked out at `version`, so it never reloads: a search counts the unindexed rows
 * and runs every one of its queries on the same rows, whatever is committed meanwhile. Closed
 * once a newer version is pinned and its last search has ended. */
interface Pinned {
  key: string;
  version: number;
  table: Promise<Table>;
  /** Searches reading it now. */
  users: number;
  /** The rows outside each index, by index name, as first read at this version. A failed read
   * is dropped. */
  tails: Map<string, Promise<Tail>>;
}

/** Opens (or, for the indexer, creates) the index at `options.uri`. */
export async function openLanceIndex(
  options: LanceIndexOptions,
  index: IndexOptions,
): Promise<LanceIndex> {
  const opened = new LanceIndex(options, index);
  await opened.open();
  return opened;
}

/** The index in LanceDB tables (F10.6): `meta` at the location, and each generation's tables
 * under `<gen>/`. One writer (the indexer) at a time; any number of readers. */
export class LanceIndex implements IndexStore {
  private readonly options: LanceIndexOptions;
  private readonly expected: GenConfig;
  private readonly deployment: string;
  private readonly now: () => number;
  private root: Connection | undefined;
  private metaTable: Table | undefined;
  private readonly gens = new Map<string, Promise<Connection>>();
  private readonly tables = new Map<string, Promise<Table>>();
  private cached: { meta: Meta; at: number } | undefined;
  /** The read of `meta` in flight, which callers asking at once (readiness probes) share. */
  private metaRead: Promise<Meta> | undefined;
  /** Counts writes to `meta`, so a read that started before one is not kept. */
  private metaWrites = 0;
  /** `metaWrites` when `meta`'s writes since its last compaction were last read from its
   * version: `maintain()` reads them again only once this worker has written since. */
  private metaCountedAt = -1;
  /** The last check that the live generation's tables can be read (`ready()`), kept like `meta`. */
  private probe: { tables: string; at: number; done: Promise<void> } | undefined;
  /** Rows committed to a generation being built since its tables were last optimized. */
  private buildRows = 0;
  /** Generations committed to since `optimizeDue` last read their versions. Undefined until
   * its first run after opening, which reads every generation's, so commits made before a
   * restart still count. */
  private committed: Set<string> | undefined;
  /** Generations whose tables have advanced past their `optimized_versions`, as last read. */
  private readonly uncompacted = new Set<string>();
  /** Generations owed a full pass (`trigger=time`) once `optimizeEvery` elapses, even if
   * nothing more is committed: a `rows` or `commits` compaction ran, or a baseline was replaced,
   * since their last one. Kept in `meta` as `<gen>.full_optimize_pending` across restarts. */
  private readonly fullPending = new Set<string>();
  /** Generations whose `events` (by table name: a scrub's copy is another table) the next pass
   * reads the full-text index of, and optimizes again if rows are still outside it. Set when an
   * optimize of `events` left rows unindexed and made headway, or when reading what it left
   * failed (`checkIndexed`). Lost on a restart: the hourly read below then finds the rows. */
  private readonly recheck = new Map<string, string>();
  /** Generations this worker has not counted the unindexed rows of, nor optimized `events` of,
   * since it opened. A worker before it may have been waiting to retry an optimize of `events`
   * (`stuck`), and that wait is lost with it. So more rows than a search scans (`scanLimit`) are
   * due at the first count, however few they are and whatever the versions say. */
  private readonly uncounted = new Set<string>();
  /** When the hourly read last found every row of a generation in its full-text index, so that
   * read happens once an `optimizeEvery`, not on every pass. */
  private readonly idleChecked = new Map<string, number>();
  /** The `events` table of each generation already reported as `index_unavailable`. */
  private readonly unavailable = new Map<string, string>();
  /** The `events` table of each generation whose last read after an optimize failed. Until a
   * read succeeds, another failure sets no recheck. */
  private readonly unverified = new Map<string, string>();
  /** How many hourly compactions in a row, called for by the hourly read alone, have thrown for
   * each generation. The first failure retries on the next pass; from the second, the hourly read
   * waits an `optimizeEvery` again, so an optimize that keeps throwing is tried once an interval,
   * not on every pass. This is for the other tables: `events` waits by `stuck`, and the next pass
   * compacts without it. */
  private readonly recoveryFailed = new Map<string, number>();
  /** Whether `meta` needs to be optimized after a full compaction; kept true on failure or
   * abort so the next idle pass retries it. */
  private metaOptimizePending = false;
  /** `metaWrites` when `meta` was last optimized: it is again once `META_OPTIMIZE_WRITES` more
   * have been made. `open` sets it below zero by the versions `meta` gained since its last
   * compaction (`META_OPTIMIZED_VERSION`), so the count goes on across restarts. */
  private metaOptimizedAt = 0;
  /** Commits that wrote something, by generation. `passDone` writes `meta` again only after one,
   * or once `IDLE_META_EVERY` has passed. */
  private readonly writes = new Map<string, number>();
  /** What `passDone` last wrote to `meta`, by generation: the generation's `writes` then, when,
   * and the versions of the `events` and `sessions` tables it counted, by name. Another worker
   * may commit to them (a rolling restart), so a pass writes again once they differ. A
   * compaction moves them too, and counts as a change: another worker's commit can land between
   * the version read before an optimize and the optimize, and the version it produces then holds
   * that commit. Lost on a restart, so the first pass after one writes. */
  private readonly caughtUpWritten = new Map<
    string,
    { writes: number; at: number; tables: Map<string, number> }
  >();
  /** The newest stamp committed to each generation's copy of the feed. `readThrough` moves
   * `feed_through` at once while one is past it, since moving it shows that entry. */
  private readonly feedStamp = new Map<string, string>();
  /** The version of each generation's copy of the feed when `readThrough` last read it for
   * entries past `feed_through`. Another worker (the outgoing one in a rolling restart) may
   * commit an entry and mark it seen, then stop before moving `feed_through`: no pass of this
   * one reads that entry, so it reads the copy again whenever its version has moved. */
  private readonly feedChecked = new Map<string, number>();
  /** When `readThrough` last wrote `feed_through`, by generation. */
  private readonly feedWritten = new Map<string, number>();
  /** Last scrub-skip warning emitted, to rate-limit expected skips during a long scrub. */
  private lastSkipLog: { key: string; at: number } | undefined;
  /** When this worker's last compaction ended and how long it took, in ms. A compaction
   * between the pages of a pass waits `MID_PASS_REST` times that long (`resting`). A restart
   * forgets it, so the first one after a restart does not wait. */
  private compacted: { at: number; took: number } | undefined;
  /** Generations whose last optimize of `events` (by table name) made no headway while more
   * rows were outside the full-text index than a search scans (`scanLimit`), or threw
   * (`threw`): how many such optimizes in a row, and when the last one ended. Searches read the
   * index alone then, so they miss those rows, a replaced session's new text among them, until
   * an optimize indexes them. `optimizeDue` tries again after a wait that doubles (`retryDue`).
   * `wait` is set when that one ends, so no other table's compaction moves the retry.
   * `deferred`: an hourly or commit-count compaction failed on `events`, or ran without it while
   * it waited, and the retry owes `events` that compaction. Lost on a restart: the first pass
   * then counts the rows again (`uncounted`). */
  private readonly stuck = new Map<string, Stuck>();
  /** The version of `events` the searches now read (`pin`). */
  private pinned: Pinned | undefined;
  /** When a reader last logged each kind of `search.lance scan` line. */
  private readonly scanLogs = new Map<string, number>();
  /** Shared bounded LanceDB Session for index + metadata caches across all connections. */
  private readonly session: Session;

  constructor(options: LanceIndexOptions, index: IndexOptions) {
    this.options = options;
    this.expected = configOf(index, options.prefix !== false);
    this.deployment = index.deployment;
    this.now = options.now ?? Date.now;
    const indexCache = options.indexCache ?? 512 * 1024 * 1024;
    const metadataCache = options.metadataCache ?? 128 * 1024 * 1024;
    this.session = new Session(BigInt(indexCache), BigInt(metadataCache));
  }

  private get prefixEnabled(): boolean {
    return this.options.prefix !== false;
  }

  /** Whether `gen` keeps word prefixes, as its stored config says. A worker opened with
   * another `prefix` builds a new generation beside the live one, and still writes, scrubs and
   * indexes the live one as it was built, so its readers keep answering `word*`. */
  private genPrefix(meta: Meta, gen: string): boolean {
    const written = meta.get(gk(gen, "config"));
    if (written === undefined) return this.prefixEnabled;
    return (JSON.parse(written) as GenConfig).prefix !== false;
  }

  private get consistency(): number {
    return this.options.readConsistency ?? 5;
  }

  location(): string {
    return this.options.uri;
  }

  private connect(uri: string): Promise<Connection> {
    return connect(uri, {
      readConsistencyInterval: this.consistency,
      session: this.session,
      ...(this.options.storageOptions ? { storageOptions: this.options.storageOptions } : {}),
    });
  }

  /** Connect, and as the indexer, make sure `meta` names this deployment and a generation
   * built for this config is live or being built. */
  async open(): Promise<void> {
    this.root = await this.connect(this.options.uri);
    this.metaTable = await this.openMeta();
    if (this.metaTable === undefined && !this.options.readOnly) {
      this.metaTable = await this.root.createEmptyTable("meta", SCHEMAS.meta, { existOk: true });
      await this.metaTable.createIndex("key", { config: Index.btree() });
    }
    const meta = await this.meta(true);
    const deployment = meta.get("deployment");
    if (deployment !== undefined && deployment !== this.deployment) {
      throw new Error(
        `the search index at ${this.location()} belongs to deployment ${deployment}, not ${this.deployment}; nothing was changed`,
      );
    }
    if (this.options.readOnly) return;
    await this.metaWritesSinceOptimized(meta);
    if (deployment === undefined) await this.setMeta({ deployment: this.deployment });
    const active = this.live(meta);
    const building = this.building(meta);
    if (building !== undefined && sameConfig(meta.get(gk(building, "config")), this.expected)) {
      return;
    }
    if (active !== undefined && sameConfig(meta.get(gk(active, "config")), this.expected)) {
      if (building !== undefined) await this.drop(building, { building: "" });
      return;
    }
    const held = active === undefined ? undefined : meta.get(gk(active, "config"));
    if (active === undefined || (held !== undefined && narrows(JSON.parse(held), this.expected))) {
      // A first build, or a live generation holding what this config leaves out (a role no
      // longer indexed, another scope): the new generation is live from the start, and
      // searches wait for it. The old one is dropped after the grace.
      const gen = newGeneration();
      await this.createGeneration(gen);
      const old = [active, building]
        .filter((g): g is string => g !== undefined)
        .map((g) => ({ gen: g, at: this.now() }));
      await this.trash(old, { active: gen, building: "" });
      return;
    }
    // Otherwise the live generation keeps answering while the new one is built beside it.
    await this.reset();
  }

  // --- meta ---------------------------------------------------------------------------------

  /** `meta` as one map. Readers keep it `readConsistency` seconds, and share one read when
   * several ask at once (every API instance's readiness probe asks); `fresh` reads it now. */
  private meta(fresh = false): Promise<Meta> {
    const now = this.now();
    if (fresh) return this.readMeta(true, now);
    if (this.cached && now - this.cached.at < this.consistency * 1000) {
      return Promise.resolve(this.cached.meta);
    }
    if (this.metaRead === undefined) {
      const read = this.readMeta(false, now);
      const done = () => {
        if (this.metaRead === read) this.metaRead = undefined;
      };
      read.then(done, done);
      this.metaRead = read;
    }
    return this.metaRead;
  }

  private async readMeta(fresh: boolean, now: number): Promise<Meta> {
    const writes = this.metaWrites;
    const meta: Meta = new Map();
    // A reader opened before the indexer made the index finds none, and keeps that as long.
    this.metaTable ??= await this.openMeta();
    if (this.metaTable !== undefined) {
      if (fresh) await this.metaTable.checkoutLatest();
      const rows = await this.metaTable.query().select(["key", "value"]).toArray();
      for (const row of rows) meta.set(String(row.key), String(row.value));
    }
    if (writes === this.metaWrites) this.cached = { meta, at: now };
    return meta;
  }

  /** How many times `meta` has been written since its last compaction, by any worker, read
   * from its version and `META_OPTIMIZED_VERSION` in `meta` as given (read fresh). Sets
   * `metaOptimizedAt` to match, so the count goes on from there. */
  private async metaWritesSinceOptimized(meta: Meta): Promise<number> {
    const version = await (this.metaTable as Table).version();
    const optimized = Number(meta.get(META_OPTIMIZED_VERSION) ?? 0);
    const since = Math.max(0, version - optimized);
    this.metaOptimizedAt = this.metaWrites - since;
    this.metaCountedAt = this.metaWrites;
    return since;
  }

  /** Forget what was read of `meta`, after writing it. */
  private metaChanged(): void {
    this.metaWrites++;
    this.cached = undefined;
    this.metaRead = undefined;
  }

  private async openMeta(): Promise<Table | undefined> {
    const names = await (this.root as Connection).tableNames([]);
    return names.includes("meta") ? (this.root as Connection).openTable("meta") : undefined;
  }

  private async setMeta(values: Record<string, string>): Promise<void> {
    if (this.options.readOnly) throw new Error("a read-only search index writes nothing");
    const table = this.metaTable as Table;
    const rows = Object.entries(values).map(([key, value]) => ({ key, value }));
    await table
      .mergeInsert("key")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute(makeArrowTable(rows, { schema: SCHEMAS.meta }));
    this.metaChanged();
  }

  private live(meta: Meta): string | undefined {
    return meta.get("active") || undefined;
  }

  private building(meta: Meta): string | undefined {
    return meta.get("building") || undefined;
  }

  /** The generation writes go to: the one being built, else the live one. */
  private writing(meta: Meta): string | undefined {
    return this.building(meta) ?? this.live(meta);
  }

  // --- tables -------------------------------------------------------------------------------

  /** The one place a table's name is decided: a scrub replaces a table with a copy under a new
   * name, recorded in `meta`. A later split of `events` (hot and cold, or by month) changes
   * this and the merge in `query()`, not the compiler. */
  private tableName(meta: Meta, gen: string, kind: Kind): string {
    return meta.get(gk(gen, `table.${kind}`)) ?? kind;
  }

  private generationDb(gen: string): Promise<Connection> {
    let db = this.gens.get(gen);
    if (!db) {
      db = this.connect(under(this.options.uri, gen));
      db.catch(() => this.gens.delete(gen));
      this.gens.set(gen, db);
    }
    return db;
  }

  private async table(meta: Meta, gen: string, kind: Kind): Promise<Table> {
    const name = this.tableName(meta, gen, kind);
    const key = `${gen}/${name}`;
    let table = this.tables.get(key);
    if (!table) {
      table = this.generationDb(gen).then((db) => db.openTable(name));
      table.catch(() => this.tables.delete(key));
      this.tables.set(key, table);
    }
    return table;
  }

  /** A new table, with its scalar indexes unless they are to be built once it is filled. */
  private async createTable(
    gen: string,
    kind: Kind,
    name: string = kind,
    indexed = true,
  ): Promise<Table> {
    const db = await this.generationDb(gen);
    const table = await db.createEmptyTable(name, SCHEMAS[kind], { existOk: true });
    if (indexed) await this.scalarIndexes(table, kind);
    this.tables.set(`${gen}/${name}`, Promise.resolve(table));
    return table;
  }

  private async scalarIndexes(table: Table, kind: Kind): Promise<void> {
    const have = new Set((await table.listIndices()).flatMap((i) => i.columns));
    for (const [column, config] of SCALAR_INDEXES[kind]) {
      if (!have.has(column)) await table.createIndex(column, { config: config() });
    }
  }

  private async createGeneration(gen: string): Promise<void> {
    for (const kind of KINDS) await this.createTable(gen, kind);
    await this.setMeta({ [gk(gen, "config")]: JSON.stringify(this.expected) });
  }

  private async textIndexes(table: Table, kind: Kind, prefix: boolean): Promise<void> {
    for (const [column, config] of TEXT_INDEXES[kind] ?? []) {
      if (column === "text_prefix" && !prefix) continue;
      await table.createIndex(column, { config: config(), replace: true });
    }
  }

  /** Set `meta` and put a generation in the trash, kept for readers still on it. */
  private async drop(gen: string, values: Record<string, string>): Promise<void> {
    await this.trash([{ gen, at: this.now() }], values);
  }

  private async trash(items: Trash[], values: Record<string, string> = {}): Promise<void> {
    const meta = await this.meta(true);
    const held = JSON.parse(meta.get("trash") ?? "[]") as Trash[];
    await this.setMeta({ ...values, trash: JSON.stringify([...held, ...items]) });
  }

  // --- the reader ---------------------------------------------------------------------------

  async state(): Promise<IndexState> {
    const meta = await this.reading(() => this.meta());
    const gen = this.live(meta);
    const building = this.building(meta);
    const servable = gen !== undefined && this.servable(meta, gen);
    const readyAt = servable ? meta.get(gk(gen, "ready_at")) : undefined;
    const caughtUpAt = servable ? meta.get(gk(gen, "caught_up_at")) : undefined;
    const readThrough = building ? meta.get(gk(building, "feed_through")) : undefined;
    const written = gen ? meta.get(gk(gen, "config")) : undefined;
    const schema = written ? (JSON.parse(written) as GenConfig).schema : undefined;
    const rebuild = meta.get(REBUILD_REQUESTED);
    const scrub = meta.get(SCRUB_REQUESTED);
    const failed = scrubFailure(meta);
    return {
      ...(rebuild !== undefined || scrub !== undefined
        ? {
            requested: {
              ...(rebuild !== undefined ? { rebuild } : {}),
              ...(scrub !== undefined ? { scrub } : {}),
            },
          }
        : {}),
      ...(schema !== undefined && schema !== LANCE_SCHEMA ? { stale_schema: schema } : {}),
      ...(failed !== undefined ? { scrub_failed: failed } : {}),
      ...(readyAt !== undefined ? { ready_at: readyAt } : {}),
      ...(caughtUpAt !== undefined ? { caught_up_at: caughtUpAt } : {}),
      sessions: gen ? Number(meta.get(gk(gen, "sessions")) ?? 0) : 0,
      events: gen ? Number(meta.get(gk(gen, "events")) ?? 0) : 0,
      generation: gen ?? "",
      ...(building
        ? {
            building: {
              generation: building,
              ...(readThrough !== undefined ? { read_through: readThrough } : {}),
            },
          }
        : {}),
    };
  }

  async sqlTables(): Promise<SqlTables | undefined> {
    const meta = await this.reading(() => this.meta());
    const gen = this.live(meta);
    if (gen === undefined || !this.servable(meta, gen)) return undefined;
    const at = (kind: Kind) =>
      under(under(this.options.uri, gen), `${this.tableName(meta, gen, kind)}.lance`);
    return { sessions: at("sessions"), events: at("events"), llm_calls: at("llm_calls") };
  }

  /** The live generation has caught up once and each of its tables can be read; throws
   * `IndexUnavailable` when one cannot. The tables are checked at most every
   * `readConsistency` seconds, once for however many probes ask meanwhile. */
  async ready(): Promise<boolean> {
    return this.reading(async () => {
      const meta = await this.meta();
      const gen = this.live(meta);
      if (gen === undefined || !this.servable(meta, gen)) return false;
      if (meta.get(gk(gen, "ready_at")) === undefined) return false;
      await this.readable(meta, gen);
      return true;
    });
  }

  private readable(meta: Meta, gen: string): Promise<void> {
    const kinds = this.kinds(meta, gen);
    const tables = kinds.map((kind) => `${gen}/${this.tableName(meta, gen, kind)}`).join(",");
    const now = this.now();
    const held = this.probe;
    if (held?.tables === tables && now - held.at < this.consistency * 1000) return held.done;
    const done = (async () => {
      for (const kind of kinds) await (await this.table(meta, gen, kind)).countRows();
    })();
    done.catch(() => undefined);
    this.probe = { tables, at: now, done };
    return done;
  }

  /** A generation this code can read: written under its schema. */
  private servable(meta: Meta, gen: string): boolean {
    const config = meta.get(gk(gen, "config"));
    if (config === undefined) return false;
    return (JSON.parse(config) as GenConfig).schema === LANCE_SCHEMA;
  }

  /** A read that cannot reach the index is `IndexUnavailable`; a bad query stays itself. */
  private async reading<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof SearchQueryError || err instanceof IndexUnavailable) throw err;
      throw new IndexUnavailable(
        `the search index at ${this.location()} could not be read: ${(err as Error).message}`,
        { cause: err },
      );
    }
  }

  async query(q: BackendQuery): Promise<BackendResults> {
    // Compile first: a bad query is the caller's, not the index's.
    const compiled = compileMatch(q.match);
    const fts = toFts(compiled);
    // The full-text indexes this query reads. One it does not read can be behind, or missing,
    // and change nothing in its answer.
    const needed = ftsColumns(compiled).map((column) => `${column}_idx`);
    const usesPrefix = needed.includes("text_prefix_idx");
    if (usesPrefix && !this.prefixEnabled) {
      throw new SearchQueryError("prefix queries are disabled (search.lance.prefix = false)");
    }
    const where = filterSql(q);
    if (where === null) return { total: 0, hits: [] };
    return this.reading(async () => {
      const meta = await this.meta();
      const gen = this.live(meta);
      if (gen === undefined || meta.get(gk(gen, "indexed")) === undefined) {
        return { total: 0, hits: [] };
      }
      if (usesPrefix) {
        const cfg = meta.get(gk(gen, "config"));
        if (cfg !== undefined && (JSON.parse(cfg) as GenConfig).prefix === false) {
          throw new SearchQueryError("prefix queries are disabled (search.lance.prefix = false)");
        }
      }
      const pinned = await this.pin(meta, gen);
      try {
        const events = await pinned.table;
        const check = needsCheck(q.match);
        // Any `where` can be prefiltered with a scalar index; `recent` adds one at its cap.
        const filtered = where !== "" || q.sort === "recent";
        const { indexOnly, partial } = await this.tail(pinned, gen, needed, filtered);
        const cap =
          q.sort === "recent"
            ? (this.options.maxRecentRows ?? 100_000)
            : (this.options.maxScoredRows ?? 10_000);
        const want = q.offset + q.limit;
        /** One search, its rows grouped: all of them, or those of sessions updated since `from`
         * (or before `before`). */
        const search = async (range: { from?: number; before?: number } = {}) => {
          const clauses = [
            where,
            range.from === undefined ? "" : `session_updated >= ${sqlTime(range.from)}`,
            range.before === undefined ? "" : `session_updated < ${sqlTime(range.before)}`,
          ]
            .filter((c) => c !== "")
            .map((c) => `(${c})`);
          let query = events
            .query()
            .fullTextSearch(fts)
            .select([
              "owner",
              "archive_id",
              "session_updated",
              "_score",
              ...(check ? ["text"] : []),
            ])
            .withRowId()
            .limit(cap);
          if (indexOnly) query = query.fastSearch();
          if (clauses.length > 0) query = query.where(clauses.join(" AND "));
          const table = await query.toArrow();
          return { groups: this.group(table, q, check), capped: table.numRows >= cap };
        };
        // A recent search narrows to the last day, week or month only once the whole search
        // reaches its cap: below it, `total` counts every match and pages follow one order.
        let found = await search();
        if (q.sort === "recent" && found.capped) {
          found = { ...(await this.recent(search, want)), capped: true };
        }
        const sorted = [...found.groups.values()].sort(
          q.sort === "recent"
            ? (a, b) => b.updated - a.updated || b.best - a.best || (a.key < b.key ? 1 : -1)
            : (a, b) => b.best - a.best || b.updated - a.updated || (a.key < b.key ? 1 : -1),
        );
        const page = sorted.slice(q.offset, want);
        const hits = await this.hitsOf(meta, gen, events, page, q);
        return {
          total: found.groups.size,
          hits,
          ...(found.capped ? { capped: true } : {}),
          ...(partial ? { partial: true } : {}),
        };
      } finally {
        this.unpin(pinned);
      }
    });
  }

  /** The version of `events` a search reads: the one the shared handle is at, which follows
   * `readConsistency`. Every search that finds the same version shares one handle. */
  private async pin(meta: Meta, gen: string): Promise<Pinned> {
    const name = this.tableName(meta, gen, "events");
    const key = `${gen}/${name}`;
    const version = await (await this.table(meta, gen, "events")).version();
    let held = this.pinned;
    if (held?.key !== key || held.version !== version) {
      const table = this.generationDb(gen).then(async (db) => {
        const opened = await db.openTable(name);
        try {
          await opened.checkout(version);
        } catch (err) {
          opened.close();
          throw err;
        }
        return opened;
      });
      const fresh: Pinned = { key, version, table, users: 0, tails: new Map() };
      // A failed open is not kept: the next search opens again.
      table.catch(() => {
        if (this.pinned === fresh) this.pinned = undefined;
      });
      this.pinned = fresh;
      if (held !== undefined && held.users === 0) this.closePinned(held);
      held = fresh;
    }
    held.users++;
    return held;
  }

  private unpin(pinned: Pinned): void {
    pinned.users--;
    if (pinned.users === 0 && this.pinned !== pinned) this.closePinned(pinned);
  }

  private closePinned(pinned: Pinned): void {
    pinned.table.then(
      (table) => table.close(),
      () => undefined,
    );
  }

  /** The rows of `pinned` outside the index `name`, read once per version. */
  private unindexed(pinned: Pinned, name: string): Promise<Tail> {
    let read = pinned.tails.get(name);
    if (read === undefined) {
      const reading = pinned.table
        .then((table) => table.indexStats(name))
        .then((stats) => stats?.numUnindexedRows);
      // A failed read is not kept: the next search reads again.
      reading.catch(() => {
        if (pinned.tails.get(name) === reading) pinned.tails.delete(name);
      });
      pinned.tails.set(name, reading);
      read = reading;
    }
    return read;
  }

  /** How a search reads the rows of `events` committed since the worker last indexed.
   * LanceDB's normal query finds them by scanning: every search reads their text from storage
   * and tokenizes it again, about as much work per row as indexing it, and keeps nothing for
   * the next search. So a search scans at most `scanLimit()` of them: by default fewer than
   * `optimizeRows`, the count at which the worker starts a compaction of `events`. From there it
   * reads the full-text index alone (`indexOnly`, LanceDB's `fastSearch()`), and its answer is
   * `partial`: it leaves those rows out until the compaction they made due has indexed them. A
   * compaction is indexing a tail that big or about to, and on a bucket that takes a minute or
   * more; scanning the tail meanwhile slowed every search for that long. With `scanRows` 0 it
   * reads the index alone whatever the count. Rows deleted or replaced since are left out either
   * way.
   *
   * Every page is decided here alone, as a first page would be: a cursor is an offset and
   * says nothing of how the page before it was read. So two pages of one search can be read
   * in different ways, by instances at different versions or with a different `scanRows`, and
   * the offset then counts into another list of sessions. That is the shift an offset already
   * has when an upload or a compaction changes the matches between two pages. Each page says
   * `partial` for itself.
   *
   * `needed` names the full-text indexes the query reads (`ftsColumns`). Only their rows
   * count: `com*` reads `text_prefix_idx` alone, and is answered from it while `text_idx` is
   * behind or cannot be read. The worker compacts by `text_idx`'s count alone, so with
   * `scanRows` unset, a tail of another index past `scanLimit()` while `text_idx`'s is within
   * it is one no compaction is coming for: LanceDB skips that index (one of a format it cannot
   * update), and only `seshi search --rebuild` brings it up to date. Such a search scans up to
   * `MISSING_INDEX_SCAN_ROWS` rows, and logs `index_lagging`.
   *
   * `fastSearch()` leaves out more than the full-text tail. It also skips every fragment
   * outside a scalar index the filter uses (Lance 14.0.2, `Scanner::prefilter_source`), and
   * LanceDB 0.41.0 has no option that skips the full-text tail alone. A scalar index behind the
   * full-text one would hide rows that are in the full-text index: after a first build, the
   * scalar indexes hold the rows up to the build's last optimize and the full-text index holds
   * every row. A filtered search reads the index alone only when no scalar index has more rows
   * outside it than the full-text indexes it reads. Otherwise it scans, whatever `scanRows`
   * says. A search with no filter (`filtered` false: a viewer who sees everything, with no
   * other filter, by relevance) has nothing to prefilter, so its scalar indexes are not read.
   * A search by `recent` counts as filtered: once it reaches its cap, it filters by
   * `session_updated`.
   *
   * That compares counts, not fragments, because LanceDB 0.41.0's Node API gives no more:
   * `indexStats()` and `listIndices()` count an index's rows and do not name its fragments. The
   * counts decide only while the indexes' fragments are nested, each index holding every
   * fragment a smaller one holds. This writer keeps them so. `optimize()` gives an index it
   * updates every fragment the table has then. An index it skips gains none, and loses each
   * fragment the compaction rewrites. So an index holds what is left of the table as it was at
   * its last update, and one updated later holds all of that. Read with pylance after each of
   * 450 random commits, replacements, raced optimizes and skipped indexes, the fragments were
   * nested every time. Two indexes with as many rows outside them, in different fragments,
   * take another tool that builds an index over chosen fragments (pylance's
   * `create_index_uncommitted`). A table changed that way is not checked for here: an
   * index-only search with a filter could then leave out indexed rows.
   *
   * A full-text index the query reads that LanceDB no longer lists leaves every row to be
   * scanned: the search does that for up to `scanRows` rows (`MISSING_INDEX_SCAN_ROWS` when it
   * is unset), and past that it is `IndexUnavailable`. That is settled before a count that could
   * not be read is looked at: an index known to be missing has nothing for `fastSearch()` to
   * read, whatever became of the other counts. With every index listed, a count that cannot be
   * read is unknown, and the search scans rather than fail, however many rows that is.
   *
   * The counts come from the pinned version's manifest, read once per version. */
  private async tail(
    pinned: Pinned,
    gen: string,
    needed: readonly string[],
    filtered: boolean,
  ): Promise<{ indexOnly: boolean; partial: boolean }> {
    const most = this.scanLimit();
    const scan = { indexOnly: false, partial: false };
    const unknown = (err: unknown) => {
      this.scanLog(
        "stats_failed",
        "warn",
        `search.lance scan stats_failed generation=${gen} error=${failureMessage(err)}`,
      );
      return scan;
    };
    // Settled, not `all`: one count that fails must not hide another that says its index is
    // missing.
    const texts = await Promise.allSettled(needed.map((name) => this.unindexed(pinned, name)));
    const counted: number[] = [];
    let missing = false;
    let failure: PromiseRejectedResult | undefined;
    for (const read of texts) {
      if (read.status === "rejected") failure ??= read;
      else if (read.value === undefined) missing = true;
      else counted.push(read.value);
    }
    if (missing) {
      const whole = this.options.scanRows ?? MISSING_INDEX_SCAN_ROWS;
      const rows = await (await pinned.table).countRows();
      if (whole > 0 && rows <= whole) return scan;
      this.scanLog(
        "index_unavailable",
        "warn",
        `search.lance scan index_unavailable generation=${gen} rows=${rows} scan_rows=${whole}`,
      );
      throw new IndexUnavailable(
        `the search index at ${this.location()} has no full-text index this seshi can read, and ${rows} records are more than a search scans (search.lance.scan_rows = ${whole}); seshi search --rebuild makes a new one`,
      );
    }
    if (failure !== undefined) return unknown(failure.reason);
    const rows = Math.max(...counted);
    if (most > 0 && rows <= most) return scan;
    // The worker counts `text_idx` alone when it starts a compaction. An index the query reads
    // that is further behind (LanceDB skipped it) has rows no compaction is coming for while
    // that count is one a search scans. Unset, `scanRows` follows `optimizeRows` only for a
    // compaction's sake: such a tail is scanned up to the bound a missing index has.
    // A count of `text_idx` that cannot be read rules nothing out: a compaction may be coming
    // for these rows, so the search does not scan them on that account.
    if (this.options.scanRows === undefined && rows > 0 && rows <= MISSING_INDEX_SCAN_ROWS) {
      let counts: Tail | null = null;
      try {
        counts = await this.unindexed(pinned, "text_idx");
      } catch (err) {
        this.scanLog(
          "stats_failed",
          "warn",
          `search.lance scan stats_failed generation=${gen} error=${failureMessage(err)}`,
        );
      }
      if (counts !== null && (counts ?? 0) <= most) {
        this.scanLog(
          "index_lagging",
          "warn",
          `search.lance scan kept generation=${gen} reason=index_lagging unindexed_rows=${rows} scan_rows=${most}`,
        );
        return scan;
      }
    }
    if (filtered) {
      let scalars: Tail[];
      try {
        scalars = await Promise.all(
          SCALAR_INDEXES.events.map(([column]) => this.unindexed(pinned, `${column}_idx`)),
        );
      } catch (err) {
        return unknown(err);
      }
      const covered = Math.min(...counted);
      if (scalars.some((tail) => tail === undefined || tail > covered)) {
        this.scanLog(
          "index_behind",
          "warn",
          `search.lance scan kept generation=${gen} reason=index_behind unindexed_rows=${rows} scan_rows=${most}`,
        );
        return scan;
      }
    }
    if (rows === 0) return { indexOnly: true, partial: false };
    this.scanLog(
      "skipped",
      "info",
      `search.lance scan skipped generation=${gen} unindexed_rows=${rows} scan_rows=${most}`,
    );
    return { indexOnly: true, partial: true };
  }

  /** Logs `line` unless a line of its `kind` was logged in the last `SCAN_LOG_EVERY`. */
  private scanLog(kind: string, level: "info" | "warn", line: string): void {
    const now = this.now();
    const last = this.scanLogs.get(kind);
    if (last !== undefined && now - last >= 0 && now - last < SCAN_LOG_EVERY) return;
    this.scanLogs.set(kind, now);
    this.options.log?.[level](line);
  }

  async listSessions(q: SessionListQuery): Promise<SessionListPage> {
    const where = sessionsSql(q);
    if (where === null) return { sessions: [], more: false };
    return this.reading(async () => {
      const meta = await this.meta();
      const gen = this.live(meta);
      if (gen === undefined || meta.get(gk(gen, "indexed")) === undefined) {
        return { sessions: [], more: false };
      }
      const rows = await (await this.table(meta, gen, "sessions"))
        .query()
        .where(where)
        .orderBy([
          { columnName: "updated_ms", ascending: false },
          { columnName: "id", ascending: false },
        ])
        .limit(q.limit + 1)
        .toArray();
      const sessions = rows.map((r) => heldOf(r as Record<string, unknown>).session);
      // The label clauses find candidates by their text; this decides.
      const labels = Object.entries(q.labels ?? {});
      const kept =
        labels.length === 0
          ? sessions
          : sessions.filter((s) => labels.every(([k, v]) => s.labels?.[k] === v));
      return { sessions: kept.slice(0, q.limit), more: rows.length > q.limit };
    });
  }

  /** A recent search that reached the cap: its rows are the best-scored, not the newest. Look
   * back from now a day, a week, then a month, and take the first window that holds the page
   * without reaching the cap. When none does, take the largest window that did not reach it
   * and fill the page from the sessions before it; when even a day reaches it, that day. The
   * total is then a lower bound, as for any capped search. */
  private async recent(
    search: (range?: { from?: number; before?: number }) => Promise<{
      groups: Map<string, Group>;
      capped: boolean;
    }>,
    want: number,
  ): Promise<{ groups: Map<string, Group> }> {
    let whole: { groups: Map<string, Group>; from: number } | undefined;
    for (const days of RECENT_WINDOWS) {
      const from = this.now() - days * DAY;
      const windowed = await search({ from });
      if (windowed.capped) {
        if (whole === undefined) return windowed;
        break;
      }
      whole = { groups: windowed.groups, from };
      if (windowed.groups.size >= want) return windowed;
    }
    const newest = whole as { groups: Map<string, Group>; from: number };
    const older = await search({ before: newest.from });
    return { groups: merged(newest.groups, older.groups) };
  }

  /** Group matching records by session: the best score, the count, and the best few. */
  private group(table: ArrowTable, q: BackendQuery, check: boolean): Map<string, Group> {
    const groups = new Map<string, Group>();
    const rowIds = table.getChild("_rowid");
    const owners = table.getChild("owner");
    const archives = table.getChild("archive_id");
    const scores = table.getChild("_score");
    const updated = table.getChild("session_updated");
    const texts = check ? table.getChild("text") : null;
    for (let i = 0; i < table.numRows; i++) {
      if (texts && !matchesTree(String(texts.get(i)), q.match)) continue;
      const key = `${owners?.get(i)}/${archives?.get(i)}`;
      const score = Number(scores?.get(i));
      const rowId = BigInt(rowIds?.get(i) as bigint | number);
      let group = groups.get(key);
      if (!group) {
        group = { key, best: score, hits: 0, updated: num(updated?.get(i)), top: [] };
        groups.set(key, group);
      }
      group.hits++;
      group.best = Math.max(group.best, score);
      group.updated = Math.max(group.updated, num(updated?.get(i)));
      if (q.matches > 0) {
        group.top.push({ rowId, score });
        if (group.top.length > q.matches * 2) {
          group.top.sort(byScore);
          group.top.length = q.matches;
        }
      }
    }
    return groups;
  }

  /** The page's sessions, and its best records with their excerpts. `events` is the pinned
   * handle the page's groups were read from: their row ids mean nothing on another version. */
  private async hitsOf(
    meta: Meta,
    gen: string,
    events: Table,
    page: Group[],
    q: BackendQuery,
  ): Promise<BackendHit[]> {
    if (page.length === 0) return [];
    const sessions = await this.table(meta, gen, "sessions");
    const picked = page.flatMap((g) =>
      g.top
        .sort(byScore)
        .slice(0, q.matches)
        .map((t) => t.rowId),
    );
    const [rows, records] = await Promise.all([
      sessions
        .query()
        .where(`id IN (${sqlList(page.map((g) => g.key))})`)
        .limit(page.length)
        .toArray(),
      picked.length === 0
        ? Promise.resolve([])
        : events
            .takeRowIds(picked)
            .select(["content_hash", "event_index", "seq", "role", "tool_name", "ts", "text"])
            .withRowId()
            .toArray(),
    ]);
    const held = new Map(
      rows.map((r) => {
        const h = heldOf(r as Record<string, unknown>);
        return [h.row.id, h] as const;
      }),
    );
    const byRowId = new Map(records.map((r) => [BigInt(r._rowid as bigint | number), r]));
    const hits: BackendHit[] = [];
    for (const group of page) {
      const session = held.get(group.key);
      if (!session || session.removed) continue;
      const matches: BackendMatch[] = [];
      for (const { rowId } of group.top.slice(0, q.matches)) {
        const r = byRowId.get(rowId);
        if (!r) continue;
        matches.push({
          content_hash: String(r.content_hash),
          event_index: Number(r.event_index),
          seq: Number(r.seq),
          role: String(r.role) as EventRole,
          ...(r.tool_name !== null && r.tool_name !== undefined
            ? { tool_name: String(r.tool_name) }
            : {}),
          ...(r.ts !== null && r.ts !== undefined ? { timestamp: num(r.ts) } : {}),
          marked: excerpt(String(r.text), q.match),
        });
      }
      hits.push({
        session: session.session,
        score: Number(group.best.toPrecision(6)),
        hits: group.hits,
        matches,
      });
    }
    return hits;
  }

  async feed(
    after: FeedPosition | undefined,
    limit: number,
  ): Promise<{ entries: FeedRow[]; more: boolean; through: string } | null> {
    return this.reading(async () => {
      const meta = await this.meta();
      const gen = this.live(meta);
      const through = gen ? meta.get(gk(gen, "feed_through")) : undefined;
      if (gen === undefined || through === undefined) return null;
      // A generation built without the copy answers nothing until one with it catches up.
      const config = meta.get(gk(gen, "config"));
      if (config === undefined || (JSON.parse(config) as GenConfig).feed !== true) return null;
      const last = sqlString(changeStamp(through));
      let where = `stamp <= ${last}`;
      if (after) {
        const [s, o, n] = [sqlString(after.stamp), sqlString(after.owner), sqlString(after.name)];
        where += ` AND (stamp > ${s} OR (stamp = ${s} AND (owner > ${o} OR (owner = ${o} AND name > ${n}))))`;
      }
      const rows = await (await this.table(meta, gen, "changes"))
        .query()
        .where(where)
        .orderBy([{ columnName: "stamp" }, { columnName: "owner" }, { columnName: "name" }])
        .limit(limit + 1)
        .toArray();
      return {
        entries: rows.slice(0, limit).map((r) => ({
          stamp: String(r.stamp),
          owner: String(r.owner),
          name: String(r.name),
          entry: JSON.parse(String(r.entry)) as ChangeEntry,
        })),
        more: rows.length > limit,
        through,
      };
    });
  }

  async close(): Promise<void> {
    for (const table of this.tables.values()) {
      try {
        (await table).close();
      } catch {
        // Never opened.
      }
    }
    this.tables.clear();
    if (this.pinned !== undefined) this.closePinned(this.pinned);
    this.pinned = undefined;
    this.metaTable?.close();
    for (const db of this.gens.values()) {
      try {
        (await db).close();
      } catch {
        // Never connected.
      }
    }
    this.gens.clear();
    this.root?.close();
  }

  // --- the writer ---------------------------------------------------------------------------

  async generation(): Promise<string> {
    const gen = this.writing(await this.meta(true));
    if (gen === undefined) throw new IndexUnavailable("the search index has no generation");
    return gen;
  }

  private async current(gen: string): Promise<Meta | null> {
    const meta = await this.meta();
    return this.writing(meta) === gen ? meta : null;
  }

  async cursors(gen: string, owners?: readonly string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const meta = await this.current(gen);
    if (!meta) return found;
    let query = (await this.table(meta, gen, "cursors")).query();
    if (owners !== undefined) {
      if (owners.length === 0) return found;
      query = query.where(`owner IN (${sqlList(owners)})`);
    }
    for (const row of await query.toArray()) found.set(String(row.owner), String(row.cursor));
    return found;
  }

  async seen(gen: string, owner: string, keys: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    const meta = await this.current(gen);
    if (!meta || keys.length === 0) return found;
    const rows = await (await this.table(meta, gen, "seen"))
      .query()
      .where(`owner = ${sqlString(owner)} AND key IN (${sqlList(keys)})`)
      .select(["key"])
      .limit(keys.length)
      .toArray();
    for (const row of rows) found.add(String(row.key));
    return found;
  }

  /** Every row of these sessions, removed ones too. */
  private async held(
    meta: Meta,
    gen: string,
    owner: string,
    archives: readonly string[],
  ): Promise<Map<string, HeldSession>> {
    const out = new Map<string, HeldSession>();
    if (archives.length === 0) return out;
    const ids = archives.map((a) => `${owner}/${a}`);
    const rows = await (await this.table(meta, gen, "sessions"))
      .query()
      .where(`id IN (${sqlList(ids)})`)
      .limit(ids.length)
      .toArray();
    for (const row of rows) {
      const held = heldOf(row as Record<string, unknown>);
      out.set(held.row.archive_id, held);
    }
    return out;
  }

  async sessions(
    gen: string,
    owner: string,
    archives: readonly string[],
  ): Promise<Map<string, IndexedSession>> {
    const out = new Map<string, IndexedSession>();
    const meta = await this.current(gen);
    if (!meta) return out;
    for (const [archive, held] of await this.held(meta, gen, owner, archives)) {
      if (!held.removed) out.set(archive, held.session);
    }
    return out;
  }

  private eventRows(update: SessionUpdate, prefix: boolean): Record<string, unknown>[] {
    const { session } = update;
    const fields = copied(session);
    const rows: Record<string, unknown>[] = [];
    for (const event of update.events) {
      const text = indexText(event.text);
      if (text.trim() === "") continue;
      rows.push({
        // With the role: what the assistant said alongside tool calls takes its first call's
        // index, so the index alone would make it and that call one row.
        id: `${session.owner}/${session.archive_id}/${event.content_hash}/${event.event_index}/${event.role}`,
        owner: session.owner,
        archive_id: session.archive_id,
        content_hash: event.content_hash,
        event_index: event.event_index,
        seq: event.seq,
        role: event.role,
        tool_name: event.tool_name ?? null,
        tool_call_id: event.tool_call_id ?? null,
        ok: event.ok ?? null,
        ts: event.timestamp === undefined ? null : new Date(event.timestamp),
        chars: event.chars,
        text,
        text_prefix: prefix ? prefixesOf(text) : "",
        ...fields,
      });
    }
    return rows;
  }

  private callRows(update: SessionUpdate): Record<string, unknown>[] {
    const { owner, archive_id } = update.session;
    return (update.llm_calls ?? []).map((call) => ({
      id: `${owner}/${archive_id}/${call.content_hash}/${call.call_id}`,
      owner,
      archive_id,
      content_hash: call.content_hash,
      call_id: call.call_id,
      model: call.model ?? null,
      provider: call.provider ?? null,
      started_at: call.started_at === undefined ? null : new Date(call.started_at),
      ended_at: call.ended_at === undefined ? null : new Date(call.ended_at),
      ...Object.fromEntries(
        CALL_COUNTS.map((c) => [c, call[c] === undefined ? null : BigInt(call[c] as number)]),
      ),
      cost_usd: call.cost_usd ?? null,
      stop_reason: call.stop_reason ?? null,
      error: call.error ?? null,
    }));
  }

  /** One feed page, content tables first and the cursor last (F10.10). Every step is
   * idempotent, so a crash part-way is repaired by reading the page again. */
  async commit(page: PageCommit): Promise<CommitResult> {
    const meta = await this.meta(true);
    const gen = page.generation;
    if (this.writing(meta) !== gen) return { stale: true, refused: [], removed: 0 };
    this.committed?.add(gen);
    const step = async (name: CommitStep) => this.options.beforeStep?.(name);
    const owner = page.owner;
    const archives = [
      ...new Set([
        ...page.updates.map((u) => u.session.archive_id),
        ...page.removals.map((r) => r.archive),
      ]),
    ];
    // 1. Check, writing nothing: what the index holds, against each update and removal.
    const held = await this.held(meta, gen, owner, archives);
    const refused: string[] = [];
    const sessionRows: SessionRow[] = [];
    const eventRows: Record<string, unknown>[] = [];
    const callRows: Record<string, unknown>[] = [];
    /** Sessions whose earlier rows go: all of them, or all but these traces (of `events`, and
     * of `llm_calls`). */
    const doomed: { archive: string; keep: string[]; keepCalls: string[] }[] = [];
    const restamp: IndexedSession[] = [];
    /** Continued sessions whose earlier rows without a time of their own take its new one. */
    const retimed: IndexedSession[] = [];
    let removed = 0;
    let scrub = false;
    const prefix = this.genPrefix(meta, gen);
    for (const update of page.updates) {
      const { session } = update;
      const existing = held.get(session.archive_id);
      const readAt = update.read_at ?? 0;
      if (existing && existing.readAt > readAt) {
        refused.push(session.archive_id);
        continue;
      }
      if (!update.replace) {
        const holds = existing && !existing.removed ? existing.session.traces : [];
        if (JSON.stringify(holds) !== JSON.stringify(update.base ?? [])) {
          refused.push(session.archive_id);
          continue;
        }
      }
      const rows = this.eventRows(update, prefix);
      eventRows.push(...rows);
      const calls = this.callRows(update);
      callRows.push(...calls);
      // A redaction backfill: the text it replaced, even rewritten in place under the same
      // ids, stays in the files until a scrub.
      if (update.scrub) scrub = true;
      if (update.replace || !existing || existing.removed) {
        doomed.push({
          archive: session.archive_id,
          keep: [...new Set(rows.map((r) => r.content_hash as string))],
          keepCalls: [...new Set(calls.map((r) => r.content_hash as string))],
        });
      } else if (copiedChanged(existing.session, session)) {
        restamp.push(session);
      } else if (existing.session.updated_at !== session.updated_at) {
        retimed.push(session);
      }
      const row = sessionRow(session, readAt);
      sessionRows.push(row);
      held.set(session.archive_id, { row, session, readAt, removed: false });
    }
    for (const removal of page.removals) {
      const existing = held.get(removal.archive);
      if (existing && existing.readAt > removal.read_at) continue;
      if (existing && !existing.removed) removed++;
      if (removal.scrub) scrub = true;
      const base = existing?.row ?? {
        ...sessionRow(
          {
            owner,
            archive_id: removal.archive,
            format: "",
            session_id: "",
            visibility: "owner",
            updated_at: "",
            traces: [],
            event_count: 0,
          },
          0,
        ),
        updated_ms: 0n,
      };
      const row = {
        ...base,
        traces: [],
        event_count: 0,
        read_at: BigInt(removal.read_at),
        removed: true,
      };
      sessionRows.push(row);
      held.set(removal.archive, {
        row,
        session: existing?.session ?? ({} as IndexedSession),
        readAt: removal.read_at,
        removed: true,
      });
      doomed.push({ archive: removal.archive, keep: [], keepCalls: [] });
    }
    const tables = {
      events: await this.table(meta, gen, "events"),
      sessions: await this.table(meta, gen, "sessions"),
      llm_calls: await this.table(meta, gen, "llm_calls"),
    };
    // A continuation that changes a copied field (visibility, branch, labels, …) writes the
    // session's earlier rows again with it. One that only moves the session's time writes
    // again only the rows that have no time of their own: `since` and `until` read their
    // session's time, as SQLite does. The others keep their older `session_updated`, which
    // only orders recent searches.
    const fresh = new Set(eventRows.map((r) => r.id));
    const again = (row: Record<string, unknown>, session: IndexedSession) => {
      if (fresh.has(row.id)) return;
      eventRows.push({
        ...Object.fromEntries(SCHEMAS.events.fields.map((f) => [f.name, row[f.name]])),
        ts: row.ts === null ? null : new Date(num(row.ts)),
        models: list(row.models),
        labels: list(row.labels),
        ...copied(session),
      });
    };
    for (const session of restamp) {
      const earlier = await tables.events
        .query()
        .where(`owner = ${sqlString(owner)} AND archive_id = ${sqlString(session.archive_id)}`)
        .toArray();
      for (const row of earlier) again(row, session);
    }
    if (retimed.length > 0) {
      const sessions = new Map(retimed.map((s) => [s.archive_id, s]));
      const timeless = await tables.events
        .query()
        .where(
          `owner = ${sqlString(owner)} AND archive_id IN (${sqlList([...sessions.keys()])}) AND ts IS NULL`,
        )
        .toArray();
      for (const row of timeless) {
        again(row, sessions.get(String(row.archive_id)) as IndexedSession);
      }
    }
    // A page that writes nothing (an idle pass's) leaves `caught_up_at` and the counts as they
    // were: `passDone` need not write them again.
    if (sessionRows.length > 0 || page.feed.length > 0 || page.seen.length > 0) {
      this.writes.set(gen, (this.writes.get(gen) ?? 0) + 1);
    }
    // 2. events: insert and update, through the btree on id.
    await step("events");
    // In slices, so a page of long sessions fits LanceDB's memory pool (`MERGE_BYTES`). Each
    // slice is its own version; a crash between them is replayed like one between steps.
    const mergeRows = this.options.mergeRows ?? MERGE_ROWS;
    const mergeBytes = this.options.mergeBytes ?? MERGE_BYTES;
    for (const rows of slices(
      latest(eventRows, (r) => String(r.id)),
      mergeRows,
      mergeBytes,
    )) {
      await tables.events
        .mergeInsert("id")
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute(makeArrowTable(rows, { schema: SCHEMAS.events }));
    }
    // The sessions' model calls, in the same commit as their events.
    await step("llm_calls");
    for (const rows of slices(
      latest(callRows, (r) => String(r.id)),
      mergeRows,
      mergeBytes,
    )) {
      await tables.llm_calls
        .mergeInsert("id")
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute(makeArrowTable(rows, { schema: SCHEMAS.llm_calls }));
    }
    // 3. events and llm_calls again: the replaced and removed sessions' rows the page did not
    // write.
    await step("delete");
    if (doomed.length > 0) {
      const predicate = (keepOf: (d: (typeof doomed)[number]) => string[]) =>
        doomed
          .map((d) => {
            const keep = keepOf(d);
            return `(archive_id = ${sqlString(d.archive)}${
              keep.length > 0 ? ` AND content_hash NOT IN (${sqlList(keep)})` : ""
            })`;
          })
          .join(" OR ");
      await tables.events.delete(`owner = ${sqlString(owner)} AND (${predicate((d) => d.keep)})`);
      const calls = `owner = ${sqlString(owner)} AND (${predicate((d) => d.keepCalls)})`;
      if ((await tables.llm_calls.countRows(calls)) > 0) await tables.llm_calls.delete(calls);
    }
    // Before the cursor moves past it: deleted text must leave the bucket (F10.12).
    await step("scrub_due");
    if (scrub && meta.get("scrub_due") === undefined) {
      await this.setMeta({ scrub_due: new Date(this.now()).toISOString() });
    }
    // 4. sessions, tombstones included. After events, so a row never names traces whose
    // records are missing.
    await step("sessions");
    if (sessionRows.length > 0) {
      await tables.sessions
        .mergeInsert("id")
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute(
          makeArrowTable(latest(sessionRows, (r) => r.id) as unknown as Record<string, unknown>[], {
            schema: SCHEMAS.sessions,
          }),
        );
    }
    // 5. The feed's copy: an entry already kept is left as it is.
    await step("changes");
    if (page.feed.length > 0) {
      const rows = page.feed.map(({ name, entry }) => ({
        stamp: name.slice(0, name.indexOf("-")),
        owner,
        name,
        entry: JSON.stringify(entry),
      }));
      const newest =
        rows
          .map((r) => r.stamp)
          .sort()
          .at(-1) ?? "";
      if (newest > (this.feedStamp.get(gen) ?? "")) this.feedStamp.set(gen, newest);
      await (await this.table(meta, gen, "changes"))
        .mergeInsert(["stamp", "owner", "name"])
        .whenNotMatchedInsertAll()
        .execute(
          makeArrowTable(
            dedupe(rows, (r) => `${r.stamp}\n${r.name}`),
            {
              schema: SCHEMAS.changes,
            },
          ),
        );
    }
    // 6. The keys seen, then the cursor: held back from a page with refused updates that asks
    // for it, to be written with those updates planned again.
    await step("seen");
    const holdFeed = page.holdIfRefused === true && refused.length > 0;
    if (!holdFeed && (page.cursor !== undefined || page.seen.length > 0)) {
      const seen = await this.table(meta, gen, "seen");
      if (page.seen.length > 0) {
        const rows = dedupe(
          page.seen.map(({ key, at }) => ({ owner, key, at: BigInt(at) })),
          (r) => r.key,
        );
        await seen
          .mergeInsert(["owner", "key"])
          .whenNotMatchedInsertAll()
          .execute(makeArrowTable(rows, { schema: SCHEMAS.seen }));
      }
      const forget = `owner = ${sqlString(owner)} AND at < ${Math.trunc(page.forgetBefore)}`;
      if (page.forgetBefore > 0 && (await seen.countRows(forget)) > 0) await seen.delete(forget);
      await step("cursor");
      const cursors = await this.table(meta, gen, "cursors");
      const at = (
        await cursors
          .query()
          .where(`owner = ${sqlString(owner)}`)
          .limit(1)
          .toArray()
      )[0]?.cursor as string | undefined;
      if (page.cursor !== undefined && (at === undefined || page.cursor > at)) {
        await cursors
          .mergeInsert("owner")
          .whenMatchedUpdateAll()
          .whenNotMatchedInsertAll()
          .execute(makeArrowTable([{ owner, cursor: page.cursor }], { schema: SCHEMAS.cursors }));
      }
    }
    // A generation still being built has only its scalar indexes, and maintain() runs only
    // after a full pass, which a long first build may not finish for hours: without this, each
    // page's mergeInsert, delete and lookups would scan every row written since the build began.
    if (meta.get(gk(gen, "indexed")) === undefined) {
      this.buildRows += eventRows.length + sessionRows.length + page.seen.length;
      if (this.buildRows >= (this.options.buildOptimizeRows ?? 100_000)) {
        const rows = this.buildRows;
        this.buildRows = 0;
        const started = performance.now();
        try {
          await this.optimize(meta, gen);
          this.logCompact({
            gen,
            trigger: "build",
            scope: "all",
            versionsAdvanced: 0,
            buildRows: rows,
            elapsedMs: performance.now() - started,
            aborted: false,
          });
        } catch (err) {
          this.logCompactFailed({
            gen,
            trigger: "build",
            scope: "all",
            versionsAdvanced: 0,
            buildRows: rows,
            elapsedMs: performance.now() - started,
            err,
          });
          throw err;
        }
      }
    }
    return { stale: false, refused, removed };
  }

  /** After a commit that more of the pass follows (the indexer calls it): once the rows outside
   * the live generation's full-text index reach `optimizeRows`, or a retry after an optimize
   * that made no headway is due (`retryDue`), optimize `events` alone, without waiting for the
   * pass to end. A pass on a busy feed is ten pages of 500 sessions, and a
   * single page of long sessions can hold `optimizeRows` rows. Reading the count is one small
   * request, for the manifest the last commit wrote. It does nothing for a generation still
   * being built, which `commit()` optimizes by its own count.
   *
   * It runs only what the `rows` trigger would: `events`, with no version removed. The hourly
   * compaction, the one by `optimizeCommits` and the one of `meta` stay with the pass's own
   * upkeep (`maintain` at its end, `compact` at its budget), which the indexer runs straight
   * after the page it does not call this for.
   *
   * It waits after the last compaction (`resting`), which spaces these out. That is pacing, not
   * a limit on their share of a pass. The pass's own upkeep does not wait.
   *
   * Once `signal` has aborted it starts nothing. An optimize already running then runs to its
   * end, since LanceDB cannot cancel one.
   *
   * A failure is logged and does not fail the pass. Its pages are committed either way, and
   * the ones after them should be too. An optimize that threw waits for its retry
   * (`retryDue`), here and in that upkeep alike; any other failure leaves the compaction to that
   * upkeep, which reports it, and the next try from here waits as after a compaction. */
  async afterCommit(signal: AbortSignal): Promise<void> {
    if (this.options.readOnly || signal.aborted) return;
    const started = this.now();
    if (this.resting(started)) return;
    let gen: string | undefined;
    try {
      const meta = await this.meta();
      gen = this.writing(meta);
      if (gen === undefined || meta.get(gk(gen, "indexed")) === undefined) return;
      // A retry that is due runs here too, whatever the count, and though the count cannot be
      // read. With `scanRows` set below its default, the rows it waits on can be too few to
      // reach `optimizeRows`.
      if (
        !this.retryDue(gen, this.tableName(meta, gen, "events"), started) &&
        (await this.unindexedEventRows(meta, gen)) <
          (this.options.optimizeRows ?? DEFAULT_OPTIMIZE_ROWS)
      ) {
        return;
      }
      if (signal.aborted) return;
      const fresh = await this.meta(true);
      const now = this.now();
      const scrubStarted = fresh.get(SCRUB_STARTED);
      if (scrubStarted) {
        this.logCompactSkipped("scrub_in_progress", scrubStarted, now);
        return;
      }
      if (signal.aborted) return;
      await this.optimizeDue(fresh, now, signal, true);
    } catch (err) {
      const now = this.now();
      this.compacted = { at: now, took: Math.max(0, now - started) };
      this.options.log?.warn(
        `search.lance compact deferred generation=${gen ?? ""} error=${failureMessage(err)}`,
      );
    }
  }

  /** How many rows outside the full-text index of `events` a search scans: `scanRows`, or by
   * default one fewer than `optimizeRows`. A tail of `optimizeRows` rows starts a compaction, and
   * on a bucket one takes a minute or more: a search reads the index alone meanwhile rather than
   * scan the rows it is indexing. */
  private scanLimit(): number {
    return this.options.scanRows ?? (this.options.optimizeRows ?? DEFAULT_OPTIMIZE_ROWS) - 1;
  }

  /** Whether a compaction between pages must still wait. It waits until `MID_PASS_REST` times
   * as long as the last compaction took has passed since that one ended. A clock set back
   * counts as waited. */
  private resting(now: number): boolean {
    const last = this.compacted;
    if (last === undefined) return false;
    const since = now - last.at;
    return since >= 0 && since < last.took * MID_PASS_REST;
  }

  /** A first build or a rebuild commits gathered pages: each commit is a table version (six or
   * seven a page), so at one page per commit a year of a team's sessions takes hours. Once the
   * generation has caught up, each page is committed on its own, so it is searchable at once. */
  async batchRecords(gen: string): Promise<number> {
    const meta = await this.meta();
    if (this.writing(meta) !== gen || meta.get(gk(gen, "indexed")) !== undefined) return 0;
    return this.options.buildBatchRecords ?? 50_000;
  }

  async batchBytes(_gen: string): Promise<number> {
    return this.options.batchBytes ?? BATCH_BYTES;
  }

  async readThrough(gen: string, through: string): Promise<void> {
    const meta = await this.meta(true);
    if (this.writing(meta) !== gen) return;
    const held = meta.get(gk(gen, "feed_through"));
    if (held !== undefined && Date.parse(through) <= Date.parse(held)) return;
    if (held !== undefined) {
      // The newest entry past `held`, once the copy has changed since the last look: another
      // worker may have committed it and marked it seen, so no pass of this one reads it. The
      // `stamp` index makes this a few milliseconds.
      const changes = await this.table(meta, gen, "changes");
      const version = await latestVersion(changes);
      if (this.feedChecked.get(gen) !== version) {
        const rows = await changes
          .query()
          .where(`stamp > ${sqlString(changeStamp(held))}`)
          .select(["stamp"])
          .orderBy({ columnName: "stamp", ascending: false })
          .limit(1)
          .toArray();
        const newest = rows[0] === undefined ? "" : String(rows[0].stamp);
        if (newest > (this.feedStamp.get(gen) ?? "")) this.feedStamp.set(gen, newest);
        this.feedChecked.set(gen, version);
      }
    }
    // With every entry committed to the copy already at or before `held`, moving it shows no
    // reader anything new: it moves once an `IDLE_META_EVERY`, not on every pass.
    const written = this.feedWritten.get(gen);
    const unseen = (this.feedStamp.get(gen) ?? "") > (held === undefined ? "" : changeStamp(held));
    if (
      held !== undefined &&
      written !== undefined &&
      !unseen &&
      this.now() - written < IDLE_META_EVERY
    ) {
      return;
    }
    await this.setMeta({ [gk(gen, "feed_through")]: through });
    this.feedWritten.set(gen, this.now());
  }

  async passDone(gen: string, at: string): Promise<boolean> {
    const meta = await this.meta(true);
    if (this.writing(meta) !== gen) return false;
    // Never make live (or keep building) a generation already on its way out.
    if (trashed(meta).some((t) => t.gen === gen && t.table === undefined)) return false;
    // Nothing committed since this process last wrote the pass's end, by it or by another
    // worker: the counts are as they were, and `caught_up_at` moves once an `IDLE_META_EVERY`
    // (one version of `meta`, not one per pass). A generation still to be indexed, or to go
    // live, always writes.
    const writes = this.writes.get(gen) ?? 0;
    const last = this.caughtUpWritten.get(gen);
    if (
      last !== undefined &&
      last.writes === writes &&
      this.now() - last.at < IDLE_META_EVERY &&
      meta.get(gk(gen, "indexed")) !== undefined &&
      meta.get(gk(gen, "ready_at")) !== undefined &&
      this.building(meta) !== gen &&
      sameVersions(last.tables, await this.countedVersions(meta, gen))
    ) {
      return true;
    }
    const values: Record<string, string> = { [gk(gen, "caught_up_at")]: at };
    if (meta.get(gk(gen, "ready_at")) === undefined) values[gk(gen, "ready_at")] = at;
    if (meta.get(gk(gen, "indexed")) === undefined) {
      // A generation's full-text indexes are built once, when it has caught up.
      this.committed?.add(gen);
      const prefix = this.genPrefix(meta, gen);
      for (const kind of KINDS) {
        await this.textIndexes(await this.table(meta, gen, kind), kind, prefix);
      }
      values[gk(gen, "indexed")] = at;
    }
    const events = await this.table(meta, gen, "events");
    const sessions = await this.table(meta, gen, "sessions");
    // Read before the counts: a commit between the two makes the next pass count again.
    const tables = await this.countedVersions(meta, gen);
    values[gk(gen, "events")] = String(await events.countRows());
    values[gk(gen, "sessions")] = String(await sessions.countRows("removed = false"));
    // Building the full-text indexes can take minutes: decide on `meta` as it is now.
    const fresh = await this.meta(true);
    if (
      this.writing(fresh) !== gen ||
      trashed(fresh).some((t) => t.gen === gen && t.table === undefined)
    ) {
      return false;
    }
    const old = this.live(fresh);
    if (this.building(fresh) === gen) {
      // The rebuild has caught up: it goes live, and the old generation is kept a while for
      // readers still on it.
      values.active = gen;
      values.building = "";
      if (old !== undefined && old !== gen) {
        values.trash = JSON.stringify([...trashed(fresh), { gen: old, at: this.now() }]);
      }
    }
    await this.setMeta(values);
    this.caughtUpWritten.set(gen, { writes, at: this.now(), tables });
    return true;
  }

  /** The latest versions of the tables `passDone` counts, by name. Another worker may have
   * committed to them within `readConsistency`, which the handles would not show yet. */
  private async countedVersions(meta: Meta, gen: string): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const kind of ["events", "sessions"] as const) {
      const table = await this.table(meta, gen, kind);
      out.set(this.tableName(meta, gen, kind), await latestVersion(table));
    }
    return out;
  }

  /** A new generation beside the live one, which keeps answering until this one catches up
   * (F10.11). A generation already being built is dropped. */
  async reset(): Promise<string> {
    const meta = await this.meta(true);
    const gen = newGeneration();
    await this.createGeneration(gen);
    const values: Record<string, string> = { building: gen };
    const earlier = this.building(meta);
    if (earlier !== undefined) await this.drop(earlier, values);
    else await this.setMeta(values);
    return gen;
  }

  /** After a pass: drop what the grace has passed, then the scrub when due, else `optimize()`
   * when something was committed and the last is an `optimizeEvery` ago. */
  async maintain(signal: AbortSignal): Promise<void> {
    if (this.options.readOnly) return;
    const now = this.now();
    const grace = this.options.grace ?? 15 * MINUTE;
    let meta = await this.meta(true);
    await this.emptyTrash(meta, now - grace);
    if (signal.aborted) return;
    meta = await this.meta(true);
    const rebuild = meta.get(REBUILD_REQUESTED);
    if (rebuild !== undefined) {
      // `seshi search --rebuild`: the worker starts it, so no second writer ever resets the
      // index under a pass. The next pass builds the new generation.
      await this.reset();
      await this.clearRequests([[REBUILD_REQUESTED, rebuild]]);
      return;
    }
    // A scrub that failed: recorded for `state()`, its copy dropped, and thrown once this pass
    // has optimized, so the job's run records it and its log has the whole error.
    let failure: unknown;
    const started = meta.get(SCRUB_STARTED) || undefined;
    if (started !== undefined) {
      const beat = Date.parse(meta.get(SCRUB_BEAT) || started) || 0;
      // A beat this recent is another worker's scrub (X7.2 asks for one worker, but a rolling
      // deploy runs two for a while): leave it, its copy and the upkeep to that worker.
      if (now - beat < SCRUB_STALE) {
        this.logCompactSkipped("other_worker_scrub", started, now);
        return;
      }
      // Stopped part-way, killed out of memory perhaps. Without this, the next pass would
      // start it again, and again, and never index or optimize.
      failure = new Error(
        `the scrub started at ${started} did not finish: the worker stopped part-way (out of memory, or restarted)`,
      );
      await this.scrubFailed(failure);
      meta = await this.meta(true);
    }
    if (this.scrubWanted(meta, now)) {
      try {
        await this.scrub(signal);
        return;
      } catch (err) {
        // Index and optimize as on any other pass until it is tried again.
        failure = err;
        meta = await this.meta(true);
      } finally {
        releaseFreedMemory();
      }
    }
    await this.optimizeDue(meta, now, signal);
    if (failure !== undefined) throw failure;
  }

  /** Mid-pass upkeep, for a pass stopped at its budget: the compaction `optimizeDue` finds due,
   * without the trash, rebuild or scrub `maintain()` also runs. A feed busy enough that no
   * pass finishes would otherwise never compact. Nothing while a scrub runs. */
  async compact(signal: AbortSignal): Promise<void> {
    if (this.options.readOnly) return;
    const meta = await this.meta(true);
    const now = this.now();
    const scrubStarted = meta.get(SCRUB_STARTED);
    if (scrubStarted) {
      this.logCompactSkipped("scrub_in_progress", scrubStarted, now);
      return;
    }
    await this.optimizeDue(meta, now, signal);
  }

  /** `optimize()` the live generation and one being built. Every table, removing the versions
   * no reader can still hold, when something was committed and `optimizeEvery` has elapsed. The
   * tables that changed, the same way, once one has advanced `optimizeCommits` versions since
   * its last `optimize()`. `events` alone, removing no version, once its full-text index has
   * `optimizeRows` unindexed rows. Only the first moves `optimized_at`: the others leave the
   * hourly pass due, which compacts the tables they skip and removes old versions. Versions are
   * read only for a generation committed to since they were last read, or one with a full pass
   * owed whose `optimizeEvery` has come: an idle pass reads none. Index stats are read when
   * neither of the first two is due, on the pass after an optimize of `events` set a `recheck`,
   * and once an `optimizeEvery` for a generation with nothing to compact. Those two optimize
   * `events` when any row is outside the full-text index: alone (as for `optimizeRows`) for a
   * recheck, and as the hourly pass for the hourly read, which also runs when that read fails.
   * With nothing else due, those two read the index before any table version.
   *
   * An optimize of `events` that made no headway sets no recheck. While it leaves more rows
   * outside the index than a search scans (`scanLimit`), searches read the index alone and miss
   * them, so another optimize of `events` alone is due after a wait (`retryDue`). One that threw
   * waits the same way, whichever trigger ran it, whatever its count, and whatever is committed
   * meanwhile: an hourly or commit-count compaction due meanwhile runs without `events`, and its
   * retry then runs the compaction of `events` that one left out. A retry that comes due with no
   * compaction owed and few enough rows left for a search to scan ends the wait without one. One
   * whose count cannot be read runs: the optimize may go through though the read does not. A
   * restart forgets the wait, so the first count after one is held to `scanLimit` instead of
   * `optimizeRows` (`uncounted`).
   *
   * `rowsOnly` (between the pages of a pass, `afterCommit`) leaves the hourly pass, the one by
   * `optimizeCommits` and the optimize of `meta` to the pass's own upkeep. It runs only an
   * optimize of `events` alone: by `optimizeRows`, a recheck, or a retry. */
  private async optimizeDue(
    meta: Meta,
    now: number,
    signal: AbortSignal,
    rowsOnly = false,
  ): Promise<void> {
    const grace = this.options.grace ?? 15 * MINUTE;
    const every = this.options.optimizeEvery ?? HOUR;
    const most = this.options.optimizeCommits ?? DEFAULT_OPTIMIZE_COMMITS;
    const maxUnindexed = this.options.optimizeRows ?? DEFAULT_OPTIMIZE_ROWS;
    const scanned = this.scanLimit();
    // The live generation, and one being built: a build's scalar indexes need it too.
    const gens = [this.live(meta), this.building(meta)].filter((g): g is string => g !== undefined);
    // On the first run after opening, inspect every generation so commits or pending full passes
    // from before a restart still count, and any failure/abort stays queued for retry.
    if (this.committed === undefined) {
      this.committed = new Set(gens);
      for (const gen of gens) this.uncounted.add(gen);
    }
    for (const gen of gens) {
      const last = Date.parse(meta.get(gk(gen, "optimized_at")) ?? "") || 0;
      const byTime = !rowsOnly && now - last >= every;
      if (meta.get(gk(gen, FULL_OPTIMIZE_PENDING)) === "1") this.fullPending.add(gen);
      const needsFull = this.uncompacted.has(gen) || this.fullPending.has(gen);
      const recount = this.committed.has(gen);
      const indexed = meta.get(gk(gen, "indexed")) !== undefined;
      const uncounted = indexed && this.uncounted.has(gen);
      // A recheck of a table a scrub has since replaced is moot: the copy was indexed whole.
      if (this.recheck.get(gen) !== this.tableName(meta, gen, "events")) this.recheck.delete(gen);
      const flagged = this.recheck.has(gen);
      // Rows can be outside the full-text index with every version at its baseline: another
      // writer committed them under an optimize, or LanceDB skipped the index, and no recheck is
      // set for them (a restart lost it, or another worker's optimize left them). The hourly read
      // finds them, and stays due until it finds none or the hourly compaction completes.
      const checked = this.idleChecked.get(gen);
      const hourlyRead = byTime && indexed && (checked === undefined || now - checked >= every);
      const retry = indexed && this.retryDue(gen, this.tableName(meta, gen, "events"), now);
      // A retry that comes due owes `events` the compaction it was left out of, whatever its
      // count: it reads the versions to run it.
      const owed = retry && this.stuck.get(gen)?.deferred === true;
      if (!recount && !flagged && !retry && !(byTime && (needsFull || hourlyRead))) continue;

      /** The unindexed rows of `events`, or `undefined` when the read failed. */
      const probe = async () => {
        try {
          return await this.unindexedEventRows(meta, gen);
        } catch (err) {
          this.options.log?.warn(
            `search.lance compact stats_failed generation=${gen} error=${failureMessage(err)}`,
          );
          return undefined;
        }
      };
      const clean = () => {
        this.recheck.delete(gen);
        this.stuck.delete(gen);
        this.recoveryFailed.delete(gen);
        if (byTime) this.idleChecked.set(gen, now);
      };
      let unindexed: number | undefined;
      let probed = false;
      // Only a recheck or the hourly read brings a generation with nothing to recount and no full
      // pass due: read its index first, and its table versions only to compact it.
      if (!recount && !(byTime && needsFull) && !owed) {
        unindexed = await probe();
        probed = true;
        if (unindexed === 0) clean();
        if (unindexed === 0 || (unindexed === undefined && !hourlyRead && !retry)) continue;
      }

      const kinds = this.kinds(meta, gen);
      const baselineStr = meta.get(gk(gen, "optimized_versions"));
      // Pass canonical `kinds` (not scrubbed physical table names) so a legacy 0.36.1 positional
      // CSV never maps onto a scrubbed `<kind>_<suffix>` replacement table.
      const parsed = parseVersions(baselineStr, kinds);
      const versions = await this.versions(meta, gen);
      const baseline = validBaseline(parsed, versions);
      const missingBaseline = baseline.size < versions.size;
      const hasChanges = !sameVersions(baseline, versions);

      const pending = hasChanges || this.fullPending.has(gen);
      if (!pending) {
        this.committed.delete(gen);
        this.uncompacted.delete(gen);
        if (!flagged && !retry && !hourlyRead && !uncounted) continue;
      }
      if (hasChanges) this.uncompacted.add(gen);

      const scheduled = byTime && pending;
      const advanced = mostAdvanced(baseline, versions);
      const byCommits = !rowsOnly && advanced >= most;
      let byRows = false;
      let byHour = false;
      // Probe full-text index stats only when time and commit triggers are not already due.
      if (
        !scheduled &&
        !byCommits &&
        indexed &&
        (hasChanges || flagged || retry || hourlyRead || uncounted)
      ) {
        if (!probed) unindexed = await probe();
        if (unindexed === undefined) {
          // Retryable without failing this indexing pass: keep `gen` in `committed` so the next
          // pass reads again. A failed hourly read runs the hourly compaction anyway, which moves
          // `optimized_at`, so a read that keeps failing costs one compaction an `optimizeEvery`.
          // A retry that is due runs its optimize without the count.
          if (!hourlyRead && !retry) {
            this.committed.add(gen);
            continue;
          }
          byHour = hourlyRead;
          byRows = retry;
        } else {
          this.uncounted.delete(gen);
          // A recheck stays set until an optimize of `events` reads what it left (`checkIndexed`).
          if (unindexed === 0) clean();
          // Few enough rows left for a search to scan them: nothing waits on a retry. An
          // optimize that threw still does until its retry comes due: it is backing off, not
          // waiting on those rows. Then, with no compaction owed, it is done with them, so idle
          // passes do not read the index again for it.
          else if (unindexed <= scanned && (retry ? !owed : !this.stuck.get(gen)?.threw)) {
            this.stuck.delete(gen);
          }
          // `events` is still at the version an optimize that made no headway left it at: the
          // same rows would get the same result. They wait for the retry (`retryDue`), and
          // are not due by their count meanwhile. Between pages and at the pass's end, both
          // would otherwise optimize them, and the second would double the retry's wait. A
          // recheck waits too: a retry whose read after its optimize failed sets one, and the
          // same rows are no more due for that. After an optimize that threw, the rows wait for
          // the retry whatever was committed since: new rows do not make the next one succeed.
          const events = this.tableName(meta, gen, "events");
          const held = this.stuck.get(gen);
          const sameTail =
            held !== undefined &&
            !retry &&
            (held.threw === true || baseline.get(events) === versions.get(events));
          byRows =
            (!sameTail &&
              (unindexed >= maxUnindexed ||
                (flagged && unindexed > 0) ||
                (uncounted && unindexed > scanned))) ||
            (retry && (unindexed > scanned || owed));
          byHour = byTime && unindexed > 0;
        }
      }
      // Between pages only `events` is looked at: the pass's own upkeep still counts the
      // commits and the hour for this generation.
      if (!rowsOnly) this.committed.delete(gen);

      const hourly = scheduled || byHour;
      if (!hourly && !byCommits && !byRows) {
        if (missingBaseline) {
          // A legacy positional entry could not be tied to a current physical table (for example
          // after a 0.36.1 scrub, or with a baseline ahead of the current version): establish a
          // fresh named baseline now while keeping a full pass pending for `optimizeEvery`.
          const fresh = new Map(baseline);
          for (const [name, version] of versions) {
            if (!fresh.has(name)) fresh.set(name, version);
          }
          await this.setMeta({
            [gk(gen, "optimized_versions")]: formatVersions(fresh),
            [gk(gen, FULL_OPTIMIZE_PENDING)]: "1",
          });
          this.fullPending.add(gen);
        }
        continue;
      }

      const trigger: CompactTrigger = hourly ? "time" : byCommits ? "commits" : "rows";
      const scope: CompactScope = hourly ? "all" : byCommits ? "changed" : "events";
      const prune = trigger !== "rows";
      const began = this.now();
      const eventsName = this.tableName(meta, gen, "events");
      // An optimize of `events` that threw waits for its retry under every trigger. The hourly
      // and commit-count compactions run without it meanwhile: `events` goes first, and its
      // failure would stop the other tables too. Its baseline stays where it was, and a change
      // since is owed to the retry.
      const hold = this.stuck.get(gen);
      const deferred = scope !== "events" && hold?.threw === true && !retry;
      const targetKinds: readonly Kind[] = (
        scope === "events"
          ? (["events"] as const)
          : scope === "all"
            ? kinds
            : kinds.filter((k) => {
                const name = this.tableName(meta, gen, k);
                return baseline.get(name) !== versions.get(name);
              })
      ).filter((k) => !deferred || k !== "events");
      if (deferred && hold !== undefined && baseline.get(eventsName) !== versions.get(eventsName)) {
        this.stuck.set(gen, { ...hold, deferred: true });
      }
      if (targetKinds.length === 0) continue;

      const started = performance.now();
      let result: { completed: boolean; versions: Versions; concurrent: boolean };
      try {
        result = await this.optimize(meta, gen, signal, targetKinds, prune, trigger !== "time");
      } catch (err) {
        this.committed.add(gen);
        if (byHour && !scheduled) {
          const failures = (this.recoveryFailed.get(gen) ?? 0) + 1;
          this.recoveryFailed.set(gen, failures);
          if (failures >= 2) this.idleChecked.set(gen, now);
        }
        this.logCompactFailed({
          gen,
          trigger,
          scope,
          versionsAdvanced: advanced,
          unindexedRows: unindexed,
          elapsedMs: performance.now() - started,
          err,
        });
        throw err;
      }
      const elapsed = performance.now() - started;
      if (result.completed) this.recoveryFailed.delete(gen);
      if (!result.completed) {
        this.committed.add(gen);
        this.logCompact({
          gen,
          trigger,
          scope,
          versionsAdvanced: advanced,
          unindexedRows: unindexed,
          elapsedMs: elapsed,
          aborted: true,
          deferred,
        });
        return;
      }

      // Record the exact versions this optimize produced rather than a fresh read that could
      // swallow a concurrent writer's unindexed commit.
      // A deferred `events` keeps its baseline: it was not compacted.
      const updated = new Map(baseline);
      for (const [name, version] of versions) {
        if (!updated.has(name) && !(deferred && name === eventsName)) updated.set(name, version);
      }
      for (const [name, version] of result.versions) {
        updated.set(name, version);
      }
      const formatted = formatVersions(updated);

      if (scope === "all") {
        // Without `events`, the hourly pass is still owed to it: its old versions stay until
        // the next one.
        await this.setMeta({
          [gk(gen, "optimized_at")]: new Date(now).toISOString(),
          [gk(gen, "optimized_versions")]: formatted,
          [gk(gen, FULL_OPTIMIZE_PENDING)]: deferred ? "1" : "",
        });
        if (deferred) this.fullPending.add(gen);
        else this.fullPending.delete(gen);
        if (result.concurrent || deferred) {
          this.committed.add(gen);
          this.uncompacted.add(gen);
        } else {
          this.uncompacted.delete(gen);
        }
        this.metaOptimizePending = true;
      } else {
        // Partial compaction (`rows` or `commits`): update optimized tables' baselines without
        // advancing `optimized_at`, so the scheduled full pass still cleans up unchanged tables
        // and old versions when `optimizeEvery` elapses.
        await this.setMeta({
          [gk(gen, "optimized_versions")]: formatted,
          [gk(gen, FULL_OPTIMIZE_PENDING)]: "1",
        });
        this.fullPending.add(gen);
        const after = new Map(versions);
        for (const [name, version] of result.versions) after.set(name, version);
        if (result.concurrent) {
          this.committed.add(gen);
          this.uncompacted.add(gen);
        } else if (sameVersions(after, updated)) {
          this.uncompacted.delete(gen);
        }
      }

      const ended = this.now();
      this.compacted = { at: ended, took: Math.max(0, ended - began) };
      this.logCompact({
        gen,
        trigger,
        scope,
        versionsAdvanced: advanced,
        unindexedRows: unindexed,
        elapsedMs: elapsed,
        aborted: false,
        deferred,
      });
    }
    for (const gen of [...this.committed, ...this.uncompacted, ...this.fullPending]) {
      if (!gens.includes(gen)) {
        this.committed.delete(gen);
        this.uncompacted.delete(gen);
        this.fullPending.delete(gen);
      }
    }
    for (const state of [
      this.recheck,
      this.stuck,
      this.uncounted,
      this.idleChecked,
      this.unavailable,
      this.unverified,
      this.recoveryFailed,
    ]) {
      for (const gen of state.keys()) if (!gens.includes(gen)) state.delete(gen);
    }
    // After a full compaction, and on its own once `meta` has been written
    // `META_OPTIMIZE_WRITES` times since, so its versions stay few however long the other tables
    // go without one. The count is `meta`'s version less the one its last compaction recorded,
    // so it holds the writes of every worker, not only this one's. It is read only after this
    // worker has written `meta` since it last read it, so an idle pass reads no version.
    // Read as cached first, then fresh before compacting: another worker (the outgoing one in
    // a rolling restart) may have just compacted it.
    let metaDue = this.metaOptimizePending;
    if (
      !metaDue &&
      !signal.aborted &&
      !rowsOnly &&
      this.metaWrites !== this.metaCountedAt &&
      (this.metaWrites - this.metaOptimizedAt >= META_OPTIMIZE_WRITES ||
        (await this.metaWritesSinceOptimized(await this.meta())) >= META_OPTIMIZE_WRITES)
    ) {
      metaDue =
        (await this.metaWritesSinceOptimized(await this.meta(true))) >= META_OPTIMIZE_WRITES;
    }
    if (metaDue && !signal.aborted && !rowsOnly) {
      const started = performance.now();
      try {
        const metaTable = this.metaTable as Table;
        const cutoff = await pruneCutoff(metaTable, now - grace);
        await metaTable.optimize({ cleanupOlderThan: cutoff });
        this.metaOptimizePending = false;
        // The version this write makes, so it is not counted as one since.
        await this.setMeta({ [META_OPTIMIZED_VERSION]: String((await metaTable.version()) + 1) });
        this.metaOptimizedAt = this.metaWrites;
        this.metaCountedAt = this.metaWrites;
        this.options.log?.info(
          `search.lance compact table=meta duration_ms=${Math.round(performance.now() - started)}`,
        );
      } catch (err) {
        this.options.log?.error(
          `search.lance compact failed table=meta duration_ms=${Math.round(performance.now() - started)} error=${failureMessage(err)}`,
        );
        throw err;
      }
    }
  }

  private logCompactSkipped(reason: string, scrubStartedAt: string, now: number): void {
    const key = `${reason}:${scrubStartedAt}`;
    if (
      this.lastSkipLog !== undefined &&
      this.lastSkipLog.key === key &&
      now - this.lastSkipLog.at < SKIP_LOG_EVERY
    ) {
      return;
    }
    this.lastSkipLog = { key, at: now };
    this.options.log?.warn(
      `search.lance compact skipped reason=${reason} scrub_started_at=${scrubStartedAt}`,
    );
  }

  private logCompact(entry: {
    gen: string;
    trigger: CompactTrigger;
    scope: CompactScope;
    versionsAdvanced: number;
    unindexedRows?: number;
    buildRows?: number;
    elapsedMs: number;
    aborted: boolean;
    /** It ran without `events`, which waits for its retry. */
    deferred?: boolean;
  }): void {
    const rows =
      entry.buildRows !== undefined
        ? ` build_rows=${entry.buildRows}`
        : entry.unindexedRows !== undefined
          ? ` unindexed_rows=${entry.unindexedRows}`
          : "";
    const left = entry.deferred ? " deferred=events" : "";
    const line = `search.lance compact generation=${entry.gen} trigger=${entry.trigger} scope=${entry.scope} versions_advanced=${entry.versionsAdvanced}${rows} duration_ms=${Math.round(entry.elapsedMs)} aborted=${entry.aborted}${left}`;
    if (entry.aborted) this.options.log?.warn(line);
    else this.options.log?.info(line);
  }

  private logCompactFailed(entry: {
    gen: string;
    trigger: CompactTrigger;
    scope: CompactScope;
    versionsAdvanced: number;
    unindexedRows?: number;
    buildRows?: number;
    elapsedMs: number;
    err: unknown;
  }): void {
    const rows =
      entry.buildRows !== undefined
        ? ` build_rows=${entry.buildRows}`
        : entry.unindexedRows !== undefined
          ? ` unindexed_rows=${entry.unindexedRows}`
          : "";
    this.options.log?.error(
      `search.lance compact failed generation=${entry.gen} trigger=${entry.trigger} scope=${entry.scope} versions_advanced=${entry.versionsAdvanced}${rows} duration_ms=${Math.round(entry.elapsedMs)} error=${failureMessage(entry.err)}`,
    );
  }

  private async unindexedEventRows(meta: Meta, gen: string): Promise<number> {
    const events = await this.table(meta, gen, "events");
    return (await events.indexStats("text_idx"))?.numUnindexedRows ?? 0;
  }

  /** Reads the full-text index of `events` (`name`) at `produced`, the version its `optimize()`
   * just wrote over `before`, when `rowsBefore` rows were outside the index. Rows still outside
   * it are logged as `left_unindexed`, and the next pass reads the index again (`recheck`),
   * unless this optimize had rows to index and left at least as many: another would make no
   * more headway, and the hourly read tries again. A second writer that committed under the
   * optimize, or LanceDB skipping the index, can each leave rows, and the log line cannot tell
   * which did. An index missing from the stats (LanceDB drops one of a format it does not
   * support) is logged as `index_unavailable`, once per table. A failed read is logged as
   * `stats_failed` and sets the recheck, unless the last read after an optimize of this table
   * failed too: reads that keep failing leave the rows to the hourly read, not an optimize on
   * every pass. Never throws, and sets the recheck before it logs. For a generation already
   * `stuck`, that recheck waits for the retry while `events` has no new commit (`optimizeDue`).
   *
   * An optimize that made no headway and left more rows than a search scans (`scanLimit`) is
   * counted in `stuck`: searches read the index alone then, and find those rows only once an
   * optimize indexes them, so `optimizeDue` tries again after a wait (`retryDue`). */
  private async checkIndexed(
    table: Table,
    gen: string,
    name: string,
    before: number,
    produced: number,
    rowsBefore: number | undefined,
    began: number,
  ): Promise<void> {
    this.uncounted.delete(gen);
    let stats: Awaited<ReturnType<Table["indexStats"]>>;
    try {
      stats = await table.indexStats("text_idx");
    } catch (err) {
      if (this.unverified.get(gen) === name) this.recheck.delete(gen);
      else this.recheck.set(gen, name);
      this.unverified.set(gen, name);
      // This optimize went through, so one that threw before it no longer holds `events` back.
      // Whether it made headway is unknown, so one that had made none waits again.
      const held = this.stuck.get(gen);
      if (held?.threw) this.stuck.delete(gen);
      else if (held !== undefined) this.wait(gen, name, began);
      this.options.log?.warn(
        `search.lance compact stats_failed generation=${gen} error=${failureMessage(err)}`,
      );
      return;
    }
    this.unverified.delete(gen);
    const versions = `version_before=${before} version_after=${produced}`;
    if (stats === undefined) {
      this.recheck.delete(gen);
      this.stuck.delete(gen);
      if (this.unavailable.get(gen) === name) return;
      this.unavailable.set(gen, name);
      this.options.log?.warn(
        `search.lance compact index_unavailable generation=${gen} table=${name} index=text_idx ${versions}`,
      );
      return;
    }
    this.unavailable.delete(gen);
    const rows = stats.numUnindexedRows;
    const stuck = rowsBefore !== undefined && rowsBefore > 0 && rows >= rowsBefore;
    if (rows > 0 && !stuck) this.recheck.set(gen, name);
    else this.recheck.delete(gen);
    if (stuck && rows > this.scanLimit()) {
      this.wait(gen, name, began);
    } else {
      this.stuck.delete(gen);
    }
    if (rows === 0) return;
    this.options.log?.warn(
      `search.lance compact left_unindexed generation=${gen} table=${name} unindexed_rows=${rows} ${versions}`,
    );
  }

  /** Whether the retry of an optimize of `events` (`table`) that threw or made no headway
   * (`stuck`) is due. A clock set back counts as waited. */
  private retryDue(gen: string, table: string, now: number): boolean {
    const held = this.stuck.get(gen);
    if (held === undefined) return false;
    // A scrub replaced the table: its copy was indexed whole.
    if (held.table !== table) {
      this.stuck.delete(gen);
      return false;
    }
    const since = now - held.at;
    return since < 0 || since >= held.wait;
  }

  /** Counts an optimize of `events` (`table`) that started at `began` and has just thrown or
   * made no headway as `stuck`, and sets how long its retry waits. The first waits
   * `STUCK_RETRY`, or `MID_PASS_REST` times as long as this optimize took when that is longer.
   * Each one after waits twice as long as the one before, and none longer than `optimizeEvery`:
   * by then the hourly read is due as well, and the two run as one compaction. So an index
   * LanceDB keeps skipping costs a few compactions in its first hour and one an `optimizeEvery`
   * after that. */
  private wait(
    gen: string,
    table: string,
    began: number,
    failure: { threw?: true; deferred?: true } = {},
  ): void {
    const held = this.stuck.get(gen);
    const tries = held?.table === table ? held.tries + 1 : 1;
    const at = this.now();
    const first = Math.max(STUCK_RETRY, (at - began) * MID_PASS_REST);
    const wait = Math.min(this.options.optimizeEvery ?? HOUR, first * 2 ** (tries - 1));
    this.stuck.set(gen, { table, tries, at, wait, ...failure });
    this.uncounted.delete(gen);
  }

  /** The tables a generation has, as this schema's: one written under an earlier schema, still
   * live while its rebuild catches up, has no `llm_calls` (schema 1) or one without `cost_usd`
   * (schema 2), so its `llm_calls` is left alone until the generation goes. */
  private kinds(meta: Meta, gen: string): readonly Kind[] {
    return this.servable(meta, gen) ? KINDS : KINDS.filter((k) => k !== "llm_calls");
  }

  /** `optimize()` every table of `gen` (or `kinds` alone): compaction and new rows into the
   * indexes. With `prune`, it also removes the versions no reader can still hold: those that
   * stopped being current more than `grace` ago (`pruneCutoff`). Without it, it removes none.
   * Each table is opened on a connection of its own that never reloads, so the versions returned
   * are the ones this optimize wrote, not a later commit by another writer; `concurrent` says one
   * came in. Not `completed` when aborted part-way: it checks `signal` before each table, and
   * again after the reads that precede that table's `optimize()`. In an indexed generation, it
   * reads the full-text index of `events` before and after optimizing it (`checkIndexed`). There,
   * an `events` that throws waits for its retry whichever compaction ran it, the first time too.
   * The next pass or page does not try it again, and compacts the other tables without it. */
  private async optimize(
    meta: Meta,
    gen: string,
    signal?: AbortSignal,
    kinds?: readonly Kind[],
    prune = true,
    incremental = false,
  ): Promise<{ completed: boolean; versions: Versions; concurrent: boolean }> {
    const grace = this.options.grace ?? 15 * MINUTE;
    const targetKinds = kinds ?? this.kinds(meta, gen);
    const versions: Versions = new Map();
    // A generation still being built has no full-text index to fall behind.
    const indexed = meta.get(gk(gen, "indexed")) !== undefined;
    let concurrent = false;
    const db = await connect(under(this.options.uri, gen), {
      session: this.session,
      ...(this.options.storageOptions ? { storageOptions: this.options.storageOptions } : {}),
    });
    try {
      for (const kind of targetKinds) {
        if (signal?.aborted) return { completed: false, versions, concurrent };
        const name = this.tableName(meta, gen, kind);
        const check = kind === "events" && indexed;
        const began = this.now();
        let table: Table | undefined;
        try {
          table = await db.openTable(name);
          const cleanupOlderThan = prune
            ? await pruneCutoff(table, this.now() - grace)
            : KEEP_EVERY_VERSION;
          const before = await table.version();
          // Unknown when the read fails: `checkIndexed` then sets a recheck for any row left.
          const rowsBefore = check
            ? await table.indexStats("text_idx").then(
                (stats) => stats?.numUnindexedRows,
                () => undefined,
              )
            : undefined;
          // The reads above take time, on object storage most of all, and LanceDB cannot
          // cancel an optimize. One told to stop meanwhile starts none.
          if (signal?.aborted) return { completed: false, versions, concurrent };
          const compactionOptions =
            kind === "events"
              ? incremental
                ? {
                    maxSourceRows: 50_000,
                    targetRowsPerFragment: 250_000,
                    ioBufferSize: 32 * 1024 * 1024,
                    batchSize: 1024,
                  }
                : {
                    targetRowsPerFragment: 250_000,
                    ioBufferSize: 32 * 1024 * 1024,
                    batchSize: 1024,
                  }
              : undefined;
          await table.optimize({
            cleanupOlderThan,
            ...(compactionOptions ? { compactionOptions } : {}),
          });
          const produced = await table.version();
          versions.set(name, produced);
          if (check) {
            await this.checkIndexed(table, gen, name, before, produced, rowsBefore, began);
          }
          await table.checkoutLatest();
          if ((await table.version()) > produced) concurrent = true;
          const cached = this.tables.get(`${gen}/${name}`);
          if (cached !== undefined) await (await cached).checkoutLatest();
        } catch (err) {
          if (check) {
            const owed = prune || this.stuck.get(gen)?.deferred === true;
            this.wait(gen, name, began, { threw: true, ...(owed ? { deferred: true } : {}) });
          }
          throw err;
        } finally {
          table?.close();
        }
      }
    } finally {
      db.close();
      releaseFreedMemory();
    }
    return { completed: true, versions, concurrent };
  }

  /** The tables' versions, by name: what changes when anything was committed. */
  private async versions(meta: Meta, gen: string): Promise<Versions> {
    const out: Versions = new Map();
    for (const kind of this.kinds(meta, gen)) {
      const table = await this.table(meta, gen, kind);
      out.set(this.tableName(meta, gen, kind), await table.version());
    }
    return out;
  }

  /** Whether this pass scrubs: something is due, and it is a `scrubEvery` since the last
   * scrub, or one was asked for. After a failure, not until its retry time, unless asked for
   * since: a request other than the one the failed scrub started with. Compared by value, not
   * time, since the CLI that asks and the worker that failed read different clocks. */
  private scrubWanted(meta: Meta, now: number): boolean {
    const requested = meta.get(SCRUB_REQUESTED);
    if (meta.get("scrub_due") === undefined && requested === undefined) return false;
    const failed = scrubFailure(meta);
    if (failed !== undefined) {
      if (requested !== undefined && requested !== (meta.get(SCRUB_TRIED) ?? "")) return true;
      return now >= Date.parse(failed.retry_at);
    }
    if (requested !== undefined) return true;
    const scrubbed = Date.parse(meta.get("scrubbed_at") ?? "") || 0;
    return now - scrubbed >= (this.options.scrubEvery ?? DAY);
  }

  /** Ask the worker to scrub on its next pass (`seshi search --scrub`). Works on a read-only
   * index: it writes only the request. */
  async requestScrub(): Promise<void> {
    await this.request(SCRUB_REQUESTED);
  }

  /** Ask the worker to start a rebuild beside the live generation on its next pass (`seshi
   * search --rebuild`). Works on a read-only index: it writes only the request. */
  async requestRebuild(): Promise<void> {
    await this.request(REBUILD_REQUESTED);
  }

  private async request(key: string): Promise<void> {
    if (this.metaTable === undefined) this.metaTable = await this.openMeta();
    if (this.metaTable === undefined) {
      throw new IndexUnavailable(
        `there is no search index at ${this.location()} yet: the worker creates it on its first pass`,
      );
    }
    await this.metaTable
      .mergeInsert("key")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute(
        makeArrowTable([{ key, value: new Date(this.now()).toISOString() }], {
          schema: SCHEMAS.meta,
        }),
      );
    this.metaChanged();
  }

  /** Delete these `meta` keys, each only while it still holds the value read: a request made
   * while the work it asked for was running stays for the next pass. */
  private async clearRequests(entries: [string, string | undefined][]): Promise<void> {
    const held = entries.filter((e): e is [string, string] => e[1] !== undefined);
    if (held.length === 0) return;
    const where = held
      .map(([key, value]) => `(key = ${sqlString(key)} AND value = ${sqlString(value)})`)
      .join(" OR ");
    await (this.metaTable as Table).delete(where);
    this.metaChanged();
  }

  private async deleteMeta(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    await (this.metaTable as Table).delete(`key IN (${sqlList(keys)})`);
    this.metaChanged();
  }

  /** Rewrite `events`, `sessions` and every other table that holds deleted rows, in the live
   * generation and one being built, so deleted text leaves the storage (F10.12): copy the live
   * rows into a new table, index it, switch `meta` to it, and drop the old one, with all its
   * versions, after the grace. A failure drops the copy it was making, records itself for
   * `state()`, and is thrown; `maintain()` then tries again later (`scrubWanted`). Stopped by
   * `signal`, it drops its copy and records nothing. */
  async scrub(signal: AbortSignal): Promise<void> {
    let meta = await this.meta(true);
    // What asked for this scrub. A deletion or request that arrives while it runs leaves a
    // new value, which stays for the next scrub.
    const asked: [string, string | undefined][] = [
      ["scrub_due", meta.get("scrub_due")],
      [SCRUB_REQUESTED, meta.get(SCRUB_REQUESTED)],
    ];
    const tried = meta.get(SCRUB_TRIED);
    const gens = [this.live(meta), this.building(meta)].filter((g): g is string => g !== undefined);
    let lastBeat = this.now();
    const run: ScrubRun = {
      beat: async () => {
        if (signal.aborted) throw new ScrubAborted();
        if (this.now() - lastBeat < SCRUB_BEAT_EVERY) return;
        lastBeat = this.now();
        await this.setMeta({ [SCRUB_BEAT]: new Date(lastBeat).toISOString() });
      },
    };
    let copy: { gen: string; name: string } | undefined;
    try {
      await this.dropOrphans(meta);
      const at = new Date(lastBeat).toISOString();
      await this.setMeta({
        [SCRUB_STARTED]: at,
        [SCRUB_BEAT]: at,
        [SCRUB_TRIED]: meta.get(SCRUB_REQUESTED) ?? "",
      });
      for (const gen of gens) {
        for (const kind of this.kinds(meta, gen)) {
          await run.beat();
          meta = await this.meta(true);
          const old = await this.table(meta, gen, kind);
          // `events` and `sessions` hold session text and metadata: always rewritten, since an
          // update by mergeInsert leaves the old text in a file only older versions name, with
          // no deleted rows to show for it. The others only when they hold deleted rows.
          if (!TEXT_KINDS.has(kind) && (await old.stats()).numDeletedRows === 0) continue;
          const name = `${kind}_${Date.now().toString(36)}${crypto.randomUUID().slice(0, 6)}`;
          copy = { gen, name };
          const copied = await this.copyTable(
            old,
            gen,
            kind,
            name,
            meta.get(gk(gen, "indexed")) !== undefined,
            this.genPrefix(meta, gen),
            run,
          );
          await this.options.beforeScrubStep?.("switch", kind);
          // The copy is compacted, and its versions start again: it is the baseline the next
          // commits count from, in the same write that switches to it.
          const oldName = this.tableName(meta, gen, kind);
          const baseline = parseVersions(
            meta.get(gk(gen, "optimized_versions")),
            this.kinds(meta, gen),
          );
          baseline.delete(oldName);
          baseline.set(name, await copied.version());
          await this.trash([{ gen, table: oldName, at: this.now() }], {
            [gk(gen, `table.${kind}`)]: name,
            [gk(gen, "optimized_versions")]: formatVersions(baseline),
          });
          await this.options.beforeScrubStep?.("switched", kind);
          copy = undefined;
        }
      }
    } catch (err) {
      await this.dropCopy(copy);
      if (err instanceof ScrubAborted) {
        // Not a failure: what it asked for is still asked for, by the same request.
        if (tried === undefined) {
          await this.deleteMeta([SCRUB_STARTED, SCRUB_BEAT, SCRUB_TRIED]);
        } else {
          await this.deleteMeta([SCRUB_STARTED, SCRUB_BEAT]);
          await this.setMeta({ [SCRUB_TRIED]: tried });
        }
        return;
      }
      await this.scrubFailed(err);
      throw err;
    }
    // One write marks it finished, so a worker killed after it never takes this scrub for one
    // that stopped part-way. The keys it empties are then deleted.
    await this.setMeta({
      scrubbed_at: new Date(this.now()).toISOString(),
      ...Object.fromEntries(SCRUB_KEYS.map((key) => [key, ""])),
    });
    await this.deleteMeta(SCRUB_KEYS);
    await this.clearRequests(asked);
  }

  /** Copy `old`'s rows into a new table `name`, and index it. Its scalar indexes are built
   * over the first part of the rows and extended by `optimize()` after each further part, which
   * sorts only the new rows: built over the whole table at once from a bucket, the btree on
   * `events.id` outgrew LanceDB's memory pool at 10M records (`Resources exhausted`), and that
   * pool is set only by the environment the worker starts in (docs/seshi/lancedb-search.md,
   * "The scrub at 10M records"). Its full-text indexes are built once it is filled. Returns the copy. */
  private async copyTable(
    old: Table,
    gen: string,
    kind: Kind,
    name: string,
    text: boolean,
    prefix: boolean,
    run: ScrubRun,
  ): Promise<Table> {
    const step = (s: ScrubStep) => this.options.beforeScrubStep?.(s, kind);
    const part = this.options.scrubPartRows ?? SCRUB_PART_ROWS;
    await step("copy");
    const copy = await this.createTable(gen, kind, name, false);
    let indexed = false;
    /** Rows added since the indexes were built or last extended. */
    let unindexed = 0;
    const index = async () => {
      await run.beat();
      if (!indexed) {
        await step("index");
        await this.scalarIndexes(copy, kind);
        indexed = true;
      } else if (unindexed > 0) {
        // No reader opens the copy yet: its earlier versions can go at once.
        const started = performance.now();
        try {
          await copy.optimize({ cleanupOlderThan: new Date() });
          this.options.log?.info(
            `search.lance compact generation=${gen} trigger=scrub table=${name} duration_ms=${Math.round(performance.now() - started)}`,
          );
        } catch (err) {
          this.options.log?.error(
            `search.lance compact failed generation=${gen} trigger=scrub table=${name} duration_ms=${Math.round(performance.now() - started)} error=${failureMessage(err)}`,
          );
          throw err;
        }
      }
      unindexed = 0;
    };
    let batch: RecordBatch[] = [];
    let rows = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      await run.beat();
      await copy.add(joined(SCHEMAS[kind], batch));
      unindexed += rows;
      batch = [];
      rows = 0;
      if (unindexed >= part) await index();
    };
    for await (const records of old
      .query()
      .select(SCHEMAS[kind].fields.map((f) => String(f.name)))) {
      batch.push(records);
      rows += records.numRows;
      if (rows >= Math.min(COPY_BATCH, part)) await flush();
    }
    await flush();
    await index();
    if (text) {
      await run.beat();
      await this.textIndexes(copy, kind, prefix);
    }
    return copy;
  }

  /** Drop the copy a scrub was making, unless `meta` already names it: a switch that wrote
   * `meta` and then failed (a timeout after the write landed) made it the live table. */
  private async dropCopy(copy: { gen: string; name: string } | undefined): Promise<void> {
    if (copy === undefined) return;
    let meta: Meta;
    try {
      meta = await this.meta(true);
    } catch {
      // Not knowing, keep it: the next scrub's `dropOrphans` drops it if nothing names it.
      return;
    }
    if (KINDS.some((kind) => this.tableName(meta, copy.gen, kind) === copy.name)) return;
    await this.dropTable(copy.gen, copy.name);
  }

  /** Record a failed scrub for `state()`, and drop whatever copy it left. */
  private async scrubFailed(err: unknown): Promise<void> {
    const meta = await this.meta(true);
    try {
      await this.dropOrphans(meta);
    } catch {
      // The next scrub tries again; the failure is what must be recorded.
    }
    await this.setMeta({
      [SCRUB_FAILED]: new Date(this.now()).toISOString(),
      [SCRUB_ERROR]: failureMessage(err),
      [SCRUB_FAILURES]: String((Number(meta.get(SCRUB_FAILURES)) || 0) + 1),
    });
    await this.deleteMeta([SCRUB_STARTED, SCRUB_BEAT]);
  }

  /** Drop the tables of the live generation and one being built that `meta` neither names nor
   * holds in the trash: a copy a failed scrub could not drop, or one that stopped part-way left.
   * Each is as large as the table it copied. */
  private async dropOrphans(meta: Meta): Promise<void> {
    const trash = trashed(meta);
    for (const gen of [this.live(meta), this.building(meta)]) {
      if (gen === undefined) continue;
      const kept = new Set(KINDS.map((kind) => this.tableName(meta, gen, kind)));
      for (const item of trash) if (item.gen === gen && item.table) kept.add(item.table);
      const db = await this.generationDb(gen);
      for (const name of await db.tableNames([])) {
        if (!kept.has(name) && COPY_NAME.test(name)) await this.dropTable(gen, name);
      }
    }
  }

  private async dropTable(gen: string, name: string): Promise<void> {
    this.forget(gen, name);
    await (await this.generationDb(gen)).dropTable(name).catch(() => undefined);
  }

  private async emptyTrash(meta: Meta, before: number): Promise<void> {
    const held = trashed(meta);
    const keep: Trash[] = [];
    let changed = false;
    const live = this.live(meta);
    const building = this.building(meta);
    const values: Record<string, string> = {};
    for (const item of held) {
      // Never drop what is served: the live generation, or a table `meta` names for the live
      // generation or the one being built. Such an entry should not be here; it is forgotten.
      const current =
        item.table === undefined
          ? item.gen === live
          : (item.gen === live || item.gen === building) &&
            KINDS.some((kind) => this.tableName(meta, item.gen, kind) === item.table);
      if (current) {
        changed = true;
        continue;
      }
      // A generation being built that is in the trash is no longer built.
      if (item.table === undefined && item.gen === building && item.at <= before) {
        values.building = "";
      }
      if (item.at > before) {
        keep.push(item);
        continue;
      }
      const db = await this.generationDb(item.gen);
      if (item.table !== undefined) {
        await db.dropTable(item.table).catch(() => undefined);
        this.forget(item.gen, item.table);
      } else {
        await db.dropAllTables().catch(() => undefined);
        for (const key of [...this.tables.keys()]) {
          if (key.startsWith(`${item.gen}/`)) this.forget(item.gen, key.slice(item.gen.length + 1));
        }
        const prefix = `${item.gen}.`;
        const stale = [...meta.keys()].filter((k) => k.startsWith(prefix));
        if (stale.length > 0) {
          await (this.metaTable as Table).delete(`key IN (${sqlList(stale)})`);
          this.metaChanged();
        }
      }
      changed = true;
    }
    if (changed) await this.setMeta({ ...values, trash: JSON.stringify(keep) });
  }

  private forget(gen: string, name: string): void {
    const key = `${gen}/${name}`;
    const table = this.tables.get(key);
    this.tables.delete(key);
    table?.then((t) => t.close()).catch(() => undefined);
  }
}

/** Two searches' groups over disjoint rows, as one. */
function merged(a: Map<string, Group>, b: Map<string, Group>): Map<string, Group> {
  const out = new Map(a);
  for (const [key, group] of b) {
    const held = out.get(key);
    out.set(
      key,
      held === undefined
        ? group
        : {
            key,
            best: Math.max(held.best, group.best),
            hits: held.hits + group.hits,
            updated: Math.max(held.updated, group.updated),
            top: [...held.top, ...group.top],
          },
    );
  }
  return out;
}

/** The last row for each key: a page may write one session twice (an update, then a
 * removal), and `mergeInsert` refuses a key twice in its input. */
function latest<T>(rows: T[], key: (row: T) => string): T[] {
  const out = new Map<string, T>();
  for (const row of rows) {
    out.delete(key(row));
    out.set(key(row), row);
  }
  return [...out.values()];
}

function dedupe<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const row of rows) if (!seen.has(key(row))) seen.set(key(row), row);
  return [...seen.values()];
}

/** Batches read back as one table under the table's schema: as read, their schemas differ in
 * details (a list's item field) that Arrow refuses to join. */
function joined(schema: Schema, batches: RecordBatch[]): ArrowTable {
  return new ArrowTable(batches.map((b) => new RecordBatch(schema, b.data)));
}
