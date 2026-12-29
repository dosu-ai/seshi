import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import {
  type ChangeEntry,
  DEFAULT_SEARCH_MAX_CHARS,
  type EventRole,
  type Trace,
} from "@seshi/model";
import { callCost, pricedModels } from "@seshi/model/pricing";
import { ingest, StoreSeshi, setVisibility, tombstone } from "@seshi/pipeline";
import {
  appendChange,
  archiveId,
  FsStore,
  getBytes,
  gunzipJson,
  gzipJsonDeterministic,
  keys,
  readChanges,
  readMetadata,
  type Store,
  StoreError,
} from "@seshi/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PageCommit } from "./backend";
import {
  BEHIND_SKEW_MS,
  currentTraces,
  FEED_PAGE,
  Indexer,
  indexedCalls,
  MAX_BYTES_STEP,
  READS_AT_ONCE,
  searchableEvents,
  tracesFrom,
} from "./indexer";
import { MEMORY_INDEX } from "./paths";
import { parseQuery } from "./query";
import { SqliteIndex } from "./sqlite";
import { LOCAL_VIEWER } from "./viewer";

const formats = new FormatRegistry(BUILTIN_FORMATS);
const EVENTS = ["user", "assistant", "tool_call"] as const;
const ALL = Object.keys(DEFAULT_SEARCH_MAX_CHARS) as EventRole[];
const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
const ts = "2026-11-01T10:00:00Z";
const PAD = ` ${"context ".repeat(260)}`;

/** A whole trajectory log: past the session filter's 2000 characters. */
function log(prompt: string, answer = "done"): string {
  return (
    line({ role: "meta", source: "trajectory", cwd: "/work/widget", git_branch: "main" }) +
    line({ role: "user", content: `${prompt}${PAD}`, timestamp: ts }) +
    line({
      role: "assistant",
      content: answer,
      timestamp: "2026-11-01T10:00:05Z",
      tool_calls: [{ id: "c1", name: "Bash", args: '{"command":"git push --force"}' }],
    }) +
    line({ role: "tool", tool_call_id: "c1", content: "pushed TOOLOUTPUT", timestamp: ts })
  );
}

let dir: string;
let store: Store;
let clock: Date;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-indexer-"));
  store = new FsStore(join(dir, "bucket"));
  clock = new Date("2026-11-14T09:00:00.000Z");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function tick(ms = 1000): Date {
  clock = new Date(clock.getTime() + ms);
  return clock;
}

function db(owner = "alice", now = () => tick()) {
  return new StoreSeshi({ store, owner, formats, now });
}

/** `store`, running `hook` before the next write of a session pointer once `arm` is called:
 * after the change entry landed, before the pointer moves (a hook that throws fails the write). */
function beforePointer(hook: () => void | Promise<void>): { store: Store; arm: () => void } {
  let armed = false;
  const wrapped = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "put") {
        return async (key: string, body: Uint8Array, options?: Parameters<Store["put"]>[2]) => {
          if (armed && key.endsWith("/metadata.json")) {
            armed = false;
            await hook();
          }
          return target.put(key, body, options);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as Store;
  return { store: wrapped, arm: () => (armed = true) };
}

function setup(
  options: { lagMs?: number; pageSize?: number; budget?: number } = {},
  reading: Store = store,
) {
  const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
  const warnings: string[] = [];
  const indexer = new Indexer({
    store: reading,
    index,
    events: EVENTS,
    now: () => clock,
    ownerRefreshMs: 0,
    log: { warn: (l) => warnings.push(l) },
    ...options,
  });
  return { index, indexer, find: finder(index), warnings };
}

/** An indexer reading pages of two entries, whose index asks for `records` per commit (0: one
 * page per commit), and the sessions each commit names, as `owner:sessions`. */
function gathering(
  records: number,
  reading: Store = store,
  budget?: number,
  bytes = 0,
  pageSize = 2,
) {
  const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
  const commits: string[] = [];
  const writer = new Proxy(index, {
    get(target, prop) {
      if (prop === "batchRecords") return async () => records;
      if (prop === "batchBytes") return async () => bytes;
      if (prop === "commit") {
        return (page: PageCommit) => {
          commits.push(`${page.owner}:${page.updates.length + page.removals.length}`);
          return target.commit(page);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const indexer = new Indexer({
    store: reading,
    index: writer,
    events: EVENTS,
    now: () => clock,
    ownerRefreshMs: 0,
    pageSize,
    ...(budget !== undefined ? { budget } : {}),
  });
  return { index, indexer, commits, find: finder(index) };
}

/** `store`, counting the reads of the keys in `counted`, and running `hook` before the `nth`
 * listing of a change feed. */
function watched(options: { counted?: Set<string>; nth?: number; hook?: () => Promise<void> }) {
  const reads = { count: 0 };
  let pages = 0;
  const reading = new Proxy(store, {
    get(target, prop) {
      if (prop === "get") {
        return (key: string) => {
          if (options.counted?.has(key)) reads.count++;
          return target.get(key);
        };
      }
      if (prop === "list") {
        return async (prefix: string, opts: Parameters<Store["list"]>[1]) => {
          if (prefix.includes("/changes/") && ++pages === options.nth) await options.hook?.();
          return target.list(prefix, opts);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { reading, reads };
}

/** Continues alice's session `s0` with `n` traces, one entry each. */
async function continued(n: number): Promise<string> {
  let at = (await db().ingest({ format: "trajectory", session_id: "s0", transcript: log("alpha") }))
    .bytes_total;
  for (let i = 0; i < n; i++) {
    at = (
      await db().ingest({
        format: "trajectory",
        session_id: "s0",
        transcript: line({ role: "user", content: `part${i} continued`, timestamp: ts }),
        offset: at,
      })
    ).bytes_total;
  }
  return archiveId("alice", "trajectory", "s0");
}

/** `n` sessions of alice's, `s0`..., each of `traces` traces: one entry each. */
async function sessions(n: number, traces: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    let at = (
      await db().ingest({ format: "trajectory", session_id: `s${i}`, transcript: log(`w${i}`) })
    ).bytes_total;
    for (let t = 1; t < traces; t++) {
      at = (
        await db().ingest({
          format: "trajectory",
          session_id: `s${i}`,
          transcript: line({ role: "user", content: `w${i} part${t}`, timestamp: ts }),
          offset: at,
        })
      ).bytes_total;
    }
  }
}

type ReadKind = "entry" | "metadata" | "trace";

/** `store`, each `get` taking 5 ms and then running `before` (which may throw, or wait),
 * counting the reads in flight of each kind and in all, and the most there were at once. */
function metered(before: (key: string) => void | Promise<void> = () => {}) {
  const kind = (key: string): ReadKind =>
    key.includes("/changes/") ? "entry" : key.endsWith("/metadata.json") ? "metadata" : "trace";
  const zero = () => ({ entry: 0, metadata: 0, trace: 0, all: 0 });
  const now = zero();
  const state = {
    peak: zero(),
    count: { entry: 0, metadata: 0, trace: 0 },
    started: 0,
    get inFlight() {
      return now.all;
    },
    reset() {
      state.peak = zero();
      state.count = { entry: 0, metadata: 0, trace: 0 };
    },
    store: new Proxy(store, {
      get(target, prop, receiver) {
        if (prop !== "get") return Reflect.get(target, prop, receiver);
        return async (key: string) => {
          const k = kind(key);
          state.started++;
          state.count[k]++;
          now[k]++;
          now.all++;
          state.peak[k] = Math.max(state.peak[k], now[k]);
          state.peak.all = Math.max(state.peak.all, now.all);
          try {
            await new Promise((done) => setTimeout(done, 5));
            await before(key);
            return await target.get(key);
          } finally {
            now[k]--;
            now.all--;
          }
        };
      },
    }) as Store,
  };
  return state;
}

/** When `index` last caught up, as `behind()` takes it. */
async function caughtUp(index: SqliteIndex): Promise<string | undefined> {
  return (await index.state()).caught_up_at;
}

/** The sessions a search of `index` finds, as `owner/session_id`. */
function finder(index: SqliteIndex) {
  return async (q: string) =>
    (
      await index.query({
        match: parseQuery(q).match,
        viewer: LOCAL_VIEWER,
        sort: "relevance",
        limit: 50,
        offset: 0,
        matches: 5,
      })
    ).hits
      .map((h) => `${h.session.owner}/${h.session.session_id}`)
      .sort();
}

describe("the indexer (F10.2)", () => {
  it("indexes published sessions of every owner, with their fields", async () => {
    await db("alice").ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: log("fix the flaky checkout test"),
      project: "github.com/acme/widget",
    });
    await db("bob").ingest({
      format: "trajectory",
      session_id: "s2",
      transcript: log("tune the redis cache"),
    });
    const { index, indexer, find } = setup();
    const run = await indexer.run();
    expect(run).toMatchObject({ caught_up: true, more: false, owners: 2, entries: 2, indexed: 2 });
    expect(await find("flaky")).toEqual(["alice/s1"]);
    expect(await find("redis")).toEqual(["bob/s2"]);
    // Tool calls are indexed with their names and inputs; tool output is not by default.
    expect(await find("git push --force")).toEqual(["alice/s1", "bob/s2"]);
    expect(await find("Bash")).toEqual(["alice/s1", "bob/s2"]);
    expect(await find("TOOLOUTPUT")).toEqual([]);
    // What the assistant said alongside its tool calls is assistant text too.
    expect(await find("done")).toEqual(["alice/s1", "bob/s2"]);
    const s1 = index.session("alice", archiveId("alice", "trajectory", "s1"));
    expect(s1).toMatchObject({
      format: "trajectory",
      session_id: "s1",
      project: "github.com/acme/widget",
      branch: "main",
      source_id: "upload",
      visibility: "org",
      started_at: Date.parse(ts),
      ended_at: Date.parse("2026-11-01T10:00:05Z"),
    });
    expect((await index.state()).ready_at).toBe(clock.toISOString());
  });

  it("says an owner's feed is behind when it holds an entry the index has not read", async () => {
    await db("alice").ingest({ format: "trajectory", session_id: "s1", transcript: log("one") });
    await db("bob").ingest({ format: "trajectory", session_id: "s2", transcript: log("two") });
    const { index, indexer } = setup();
    expect(await indexer.behind("alice", await caughtUp(index))).toBe(true);
    await indexer.catchUp();
    // Its entries are inside the lag window, so listed again, but read: not behind.
    expect(await indexer.behind("alice", await caughtUp(index))).toBe(false);
    expect(await indexer.behind("bob", await caughtUp(index))).toBe(false);
    await db("alice").ingest({ format: "trajectory", session_id: "s3", transcript: log("three") });
    expect(await indexer.behind("alice", await caughtUp(index))).toBe(true);
    expect(await indexer.behind("bob", await caughtUp(index))).toBe(false);
    await indexer.catchUp();
    expect(await indexer.behind("alice", await caughtUp(index))).toBe(false);
    // An owner never read, with nothing written, is not behind.
    expect(await indexer.behind("carol", await caughtUp(index))).toBe(false);
  });

  it("is not behind for entries a catch-up held back inside the lag window", async () => {
    // An upload, then its deletion and a visibility flip, all within the lag window: the
    // upload's and the first flip's entries no longer show, so the pass leaves them unread.
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("gone") });
    await db().ingest({ format: "trajectory", session_id: "s2", transcript: log("flip") });
    const base = { store, owner: "alice", format: "trajectory", now: () => tick() };
    await tombstone({ ...base, session_id: "s1" });
    await setVisibility({ ...base, session_id: "s2", visibility: "owner" });
    await setVisibility({ ...base, session_id: "s2", visibility: "org" });
    const { index, indexer } = setup();
    tick(BEHIND_SKEW_MS + 1000);
    await indexer.catchUp();
    expect(await indexer.behind("alice", await caughtUp(index))).toBe(false);
    // One written after the catch-up still is.
    tick();
    await db().ingest({ format: "trajectory", session_id: "s3", transcript: log("new") });
    expect(await indexer.behind("alice", await caughtUp(index))).toBe(true);
  });

  it("finds an unread entry past a full page of read ones", async () => {
    await continued(3);
    const { index, indexer } = gathering(0);
    await indexer.catchUp();
    expect(await indexer.behind("alice", await caughtUp(index))).toBe(false);
    await db().ingest({ format: "trajectory", session_id: "s9", transcript: log("late") });
    expect(await indexer.behind("alice", await caughtUp(index))).toBe(true);
  });

  it("indexes where a session ran and with what: its repo, harness, version and models", async () => {
    await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript:
        line({ role: "meta", source: "trajectory", model: "gpt-9", agent_version: "1.2.3" }) +
        log("flaky test").split("\n").slice(1).join("\n"),
      project: "widget",
      repo: "github.com/acme/widget",
    });
    const { index, indexer } = setup();
    await indexer.run();
    expect(index.session("alice", archiveId("alice", "trajectory", "s1"))).toMatchObject({
      project: "widget",
      repo: "github.com/acme/widget",
      harness: "trajectory",
      models: ["gpt-9"],
    });
  });

  it("adds a continuation's events without reading the session again", async () => {
    const first = await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: log("start the migration"),
    });
    const { index, indexer, find } = setup();
    await indexer.run();
    const chunk = line({ role: "user", content: "now roll back the migration", timestamp: ts });
    await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: chunk,
      offset: first.bytes_total,
    });
    const archive = archiveId("alice", "trajectory", "s1");
    const metadata = await readMetadata(store, "alice", archive);
    expect(metadata?.traces).toHaveLength(2);
    // Only the new trace is read: remove the first trace object and it is not missed.
    await store.delete(keys.trace("alice", archive, metadata?.traces[0]?.content_hash as string));
    const run = await indexer.run();
    expect(run.indexed).toBe(1);
    expect(await find("roll back")).toEqual(["alice/s1"]);
    expect(await find("start")).toEqual(["alice/s1"]);
    expect(index.session("alice", archive)?.traces).toEqual(currentTraces(metadata as never));
    expect((await index.state()).events).toBe(4);
  });

  it("numbers events by their place in the session across its traces, as read_session does", async () => {
    const archive = await continued(2);
    const path = join(dir, "seq.sqlite");
    const index = new SqliteIndex({ path, deployment: "d", events: ALL });
    const indexer = new Indexer({ store, index, events: ALL, now: () => clock, ownerRefreshMs: 0 });
    // The first trace, then the two continuations, each read on its own pass.
    await indexer.run();
    const metadata = await readMetadata(store, "alice", archive);
    const traces = await Promise.all(
      currentTraces(metadata as never).map(async (hash) => ({
        hash,
        trace: gunzipJson<Trace>(
          (await getBytes(store, keys.trace("alice", archive, hash))) as Uint8Array,
        ),
      })),
    );
    expect(traces).toHaveLength(3);
    const flat = traces.flatMap(({ hash, trace }) => trace.events.map((e) => ({ hash, e })));
    const rows = new Database(path, { readonly: true })
      .query(
        `SELECT e.content_hash, e.event_index, e.seq, e.role, t.text
         FROM events e JOIN events_text t ON t.rowid = e.id ORDER BY e.seq, e.role`,
      )
      .all() as { content_hash: string; event_index: number; seq: number; role: string }[];
    expect(rows.length).toBeGreaterThan(3);
    for (const row of rows) {
      const at = flat[row.seq];
      expect(at?.hash).toBe(row.content_hash);
      // What the assistant said alongside tool calls takes its first call's place.
      if (row.role !== "assistant" || at?.e.role === "assistant") {
        expect([at?.e.index, at?.e.role]).toEqual([row.event_index, row.role]);
      }
    }
    expect(index.session("alice", archive)?.event_count).toBe(flat.length);
    await index.close();
  });

  it("cuts each role's text to its cap and keeps its full length, its tool call id and outcome", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("cap me") });
    const archive = archiveId("alice", "trajectory", "s1");
    const metadata = await readMetadata(store, "alice", archive);
    const key = keys.trace("alice", archive, metadata?.head as string);
    const trace = gunzipJson<Trace>((await getBytes(store, key)) as Uint8Array);
    const result = trace.events.findIndex((e) => e.role === "tool_result");
    const long = `${"x".repeat(300)} TAILWORD`;
    trace.events[result] = {
      ...(trace.events[result] as Trace["events"][number]),
      text: long,
      ok: false,
    };
    trace.llm_calls = [
      {
        id: "call-1",
        model: "opus",
        provider: "anthropic",
        started_at: "2026-11-01T10:00:01Z",
        ended_at: "2026-11-01T10:00:04Z",
        duration_ms: 3000,
        usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 4 },
        stop_reason: "tool_use",
      },
      { id: "call-1", model: "repeated id" },
    ];
    await store.put(key, gzipJsonDeterministic(trace));
    const path = join(dir, "caps.sqlite");
    const maxChars = { ...DEFAULT_SEARCH_MAX_CHARS, tool_result: 256 };
    const index = new SqliteIndex({ path, deployment: "d", events: ALL, max_chars: maxChars });
    const indexer = new Indexer({ store, index, events: ALL, maxChars, now: () => clock });
    await indexer.run();
    const raw = new Database(path, { readonly: true });
    expect(
      raw
        .query(
          `SELECT e.role, e.tool_name, e.tool_call_id, e.ok, e.chars, length(t.text) AS kept
           FROM events e JOIN events_text t ON t.rowid = e.id WHERE e.role = 'tool_result'`,
        )
        .get(),
    ).toEqual({
      role: "tool_result",
      tool_name: "Bash",
      tool_call_id: "c1",
      ok: 0,
      chars: long.length,
      kept: 256,
    });
    expect(raw.query("SELECT tool_call_id FROM events WHERE role = 'tool_call'").get()).toEqual({
      tool_call_id: "c1",
    });
    expect(raw.query("SELECT * FROM llm_calls").all()).toEqual([
      expect.objectContaining({
        content_hash: metadata?.head,
        call_id: "call-1",
        model: "opus",
        provider: "anthropic",
        started_at: Date.parse("2026-11-01T10:00:01Z"),
        ended_at: Date.parse("2026-11-01T10:00:04Z"),
        duration_ms: 3000,
        input_tokens: 120,
        output_tokens: 30,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: null,
        total_tokens: null,
        stop_reason: "tool_use",
        error: null,
      }),
    ]);
    // Past the cap is not searched.
    expect(await finder(index)("TAILWORD")).toEqual([]);
    expect(await finder(index)("cap")).toEqual(["alice/s1"]);
    await index.close();
  });

  it("never puts back a session a slower run read before a faster run indexed it", async () => {
    const first = await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: log("original"),
    });
    const { index, indexer: fast, find } = setup();
    // A second process sharing the index file: its first metadata read returns, then it stalls
    // before it can use what it read.
    let reached = () => {};
    const stalled = new Promise<void>((resolve) => (reached = resolve));
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let armed = true;
    const slowStore = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return async (key: string) => {
            const got = await target.get(key);
            if (armed && key.endsWith("/metadata.json")) {
              armed = false;
              reached();
              await gate;
            }
            return got;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Store;
    const slow = new Indexer({
      store: slowStore,
      index,
      events: EVENTS,
      now: () => clock,
      ownerRefreshMs: 0,
    });
    const slowRun = slow.run();
    await stalled;
    await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: line({ role: "user", content: "appended later", timestamp: ts }),
      offset: first.bytes_total,
    });
    tick();
    await fast.run();
    expect(await find("appended")).toEqual(["alice/s1"]);
    tick();
    release();
    await slowRun;
    expect(await find("appended")).toEqual(["alice/s1"]);
    expect(await find("original")).toEqual(["alice/s1"]);
  });

  it("drops a replaced session's earlier text (X4.6)", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("old words") });
    const { indexer, find } = setup();
    await indexer.run();
    await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: log("brand new words"),
      replace: true,
    });
    const entries = (await readChanges(store, "alice")).entries;
    expect(entries.at(-1)?.entry).toMatchObject({ kind: "published", replace: true });
    await indexer.run();
    expect(await find("old")).toEqual([]);
    expect(await find("brand")).toEqual(["alice/s1"]);
  });

  it("reads a session again from a replacing entry's trace, even when its trace list looks the same (07)", async () => {
    // A redaction backfill whose new trace keeps the old hash (only what the hash leaves out
    // changed) rewrites the object in place: the metadata's trace list is unchanged, and only
    // the replacing entry says the index's copy is stale.
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("stale words") });
    const archive = archiveId("alice", "trajectory", "s1");
    const { index, indexer, find } = setup();
    await indexer.run();
    expect(await find("stale")).toEqual(["alice/s1"]);
    const metadata = await readMetadata(store, "alice", archive);
    const hash = metadata?.head as string;
    const key = keys.trace("alice", archive, hash);
    const trace = gunzipJson<Trace>((await getBytes(store, key)) as Uint8Array);
    const first = trace.events.findIndex((e) => e.role === "user");
    trace.events[first] = { ...(trace.events[first] as Trace["events"][number]), text: "fresh" };
    await store.put(key, gzipJsonDeterministic(trace));
    await appendChange(store, {
      kind: "published",
      at: tick().toISOString(),
      owner: "alice",
      archive_id: archive,
      session_id: "s1",
      format: "trajectory",
      content_hash: hash,
      writer: { kind: "admin", principal: "admin", source_id: "redaction" },
      owner_basis: "verified",
      replace: true,
      reason: "redacted",
    });
    expect(await indexer.run()).toMatchObject({ entries: 1, indexed: 1 });
    expect(await find("stale")).toEqual([]);
    expect(await find("fresh")).toEqual(["alice/s1"]);
    expect(index.session("alice", archive)?.traces).toEqual([hash]);
  });

  it("removes a tombstoned session and follows visibility changes (F10.4)", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("alpha") });
    await db().ingest({ format: "trajectory", session_id: "s2", transcript: log("beta") });
    const { index, indexer, find } = setup();
    await indexer.run();
    await setVisibility({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s2",
      visibility: "owner",
      now: () => tick(),
    });
    await tombstone({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      now: () => tick(),
    });
    const run = await indexer.run();
    expect(run).toMatchObject({ removed: 1, indexed: 1 });
    expect(await find("alpha")).toEqual([]);
    expect(index.session("alice", archiveId("alice", "trajectory", "s2"))?.visibility).toBe(
      "owner",
    );
  });

  it("reads each entry once, and nothing when nothing changed", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("alpha") });
    const { indexer } = setup();
    expect((await indexer.run()).entries).toBe(1);
    expect(await indexer.run()).toMatchObject({ entries: 0, indexed: 0, caught_up: true });
  });

  it("finds entries a slow clock stamped behind its cursor, within the lag window", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("first") });
    const { indexer, find } = setup({ lagMs: 5 * 60 * 1000 });
    await indexer.run();
    // A laptop whose clock runs two minutes behind writes after the cursor moved.
    const behind = new Date(clock.getTime() - 2 * 60 * 1000);
    await db("alice", () => behind).ingest({
      format: "trajectory",
      session_id: "s2",
      transcript: log("skewed"),
    });
    // And one ten minutes behind: outside the window, found only with the next change.
    const far = new Date(clock.getTime() - 10 * 60 * 1000);
    await db("alice", () => far).ingest({
      format: "trajectory",
      session_id: "s3",
      transcript: log("faraway"),
    });
    await indexer.run();
    expect(await find("skewed")).toEqual(["alice/s2"]);
    expect(await find("faraway")).toEqual([]);
  });

  it("indexes a session as it is now, even when its latest entry is missing", async () => {
    const first = await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: log("original"),
    });
    const { indexer, find } = setup();
    await indexer.run();
    await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: line({ role: "user", content: "appended later", timestamp: ts }),
      offset: first.bytes_total,
    });
    // An entry lost some other way (writers no longer lose one: decision 7 of 18 writes it
    // before the pointer moves): deleted by hand.
    const listed = await store.list(keys.changes("alice"));
    await store.delete(listed.keys.at(-1) as string);
    await indexer.run();
    expect(await find("appended")).toEqual([]);
    // The session's next change (any kind) brings the index up to date.
    await setVisibility({
      store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      visibility: "owner",
      now: () => tick(),
    });
    await indexer.run();
    expect(await find("appended")).toEqual(["alice/s1"]);
  });

  it("reads an entry again until the session's pointer shows its change (decision 7 of 18)", async () => {
    const first = await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: log("original"),
    });
    await db().ingest({ format: "trajectory", session_id: "s2", transcript: log("hidden") });
    const { index, indexer, find } = setup();
    await indexer.run();
    // Each write's pointer update lets the indexer run first: it reads the change entry before
    // the change is in the metadata.
    const seenBetween: string[][] = [];
    let query = "";
    const between = beforePointer(async () => {
      tick();
      await indexer.run();
      seenBetween.push(await find(query));
    });
    const through = (now = () => tick()) =>
      new StoreSeshi({ store: between.store, owner: "alice", formats, now });
    const archive = (id: string) => archiveId("alice", "trajectory", id);

    query = "appended";
    between.arm();
    await through().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: line({ role: "user", content: "appended later", timestamp: ts }),
      offset: first.bytes_total,
    });
    tick();
    await indexer.run();
    expect(seenBetween.at(-1)).toEqual([]);
    expect(await find("appended")).toEqual(["alice/s1"]);

    query = "newcomer";
    between.arm();
    await through().ingest({ format: "trajectory", session_id: "s3", transcript: log("newcomer") });
    tick();
    await indexer.run();
    expect(seenBetween.at(-1)).toEqual([]);
    expect(await find("newcomer")).toEqual(["alice/s3"]);

    query = "hidden";
    between.arm();
    await tombstone({
      store: between.store,
      owner: "alice",
      format: "trajectory",
      session_id: "s2",
      now: () => tick(),
    });
    tick();
    await indexer.run();
    expect(seenBetween.at(-1)).toEqual(["alice/s2"]);
    expect(await find("hidden")).toEqual([]);

    between.arm();
    await setVisibility({
      store: between.store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      visibility: "owner",
      now: () => tick(),
    });
    expect(index.session("alice", archive("s1"))?.visibility).toBe("org");
    tick();
    await indexer.run();
    expect(index.session("alice", archive("s1"))?.visibility).toBe("owner");
    // Every entry is now shown by its session's metadata: nothing is read again.
    expect((await indexer.run()).entries).toBe(0);
  });

  it("keeps a visibility change that lands after an earlier pointer showed the same visibility", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("keys") });
    const archive = archiveId("alice", "trajectory", "s1");
    const { index, indexer } = setup();
    await indexer.run();
    const set = (target: Store, visibility: "org" | "owner") =>
      setVisibility({
        store: target,
        owner: "alice",
        format: "trajectory",
        session_id: "s1",
        visibility,
        now: () => tick(),
      });
    // Writer 1 makes it owner-only: it has read the pointer (org) and written its entry. Before
    // its pointer write, writer 2 does the same and lands, the indexer reads both entries
    // against metadata that says owner-only, then writer 3 makes it visible to the org again.
    const slow = beforePointer(async () => {
      await set(store, "owner");
      tick();
      await indexer.run();
      await set(store, "org");
      tick();
      await indexer.run();
      expect(index.session("alice", archive)?.visibility).toBe("org");
    });
    slow.arm();
    // Writer 1's write gets a 412, reads org, and makes it owner-only: with an entry of its own.
    await set(slow.store, "owner");
    expect((await readMetadata(store, "alice", archive))?.visibility).toBe("owner");
    tick();
    await indexer.run();
    expect(index.session("alice", archive)?.visibility).toBe("owner");
  });

  it("reads a replace by the session's first trace again until it lands (X4.6)", async () => {
    // A session of two traces, and a replace by its first trace's content: the log as it was
    // before its continuation, sent again as a replace (a rebuild of a session the adapter
    // reads the same).
    const records = (...texts: string[]) =>
      [
        { role: "meta", source: "trajectory" },
        ...texts.map((content, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          content,
          timestamp: ts,
        })),
      ] as never;
    const publish = (target: Store, texts: string[], extra: Record<string, unknown> = {}) =>
      ingest({
        store: target,
        owner: "alice",
        records: records(...texts),
        now: () => tick(),
        ...extra,
        metadata: {
          session_id: "s1",
          format: "trajectory",
          ...((extra.metadata as object | undefined) ?? {}),
        },
      } as never);
    const first = await publish(store, ["fix the flaky test", "fixed"]);
    await publish(store, ["print the db password", "here it is"], {
      metadata: { continuation: { from_record: 3, prefix_sha256: "0".repeat(64) } },
    });
    const { indexer, find } = setup();
    await indexer.run();
    expect(await find("password")).toEqual(["alice/s1"]);
    const between = beforePointer(async () => {
      tick();
      await indexer.run();
    });
    between.arm();
    await publish(between.store, ["fix the flaky test", "fixed"], { replace: true });
    const metadata = await readMetadata(store, "alice", archiveId("alice", "trajectory", "s1"));
    expect(metadata?.traces.map((t) => t.content_hash)).toEqual([first.content_hash]);
    tick();
    await indexer.run();
    expect(await find("password")).toEqual([]);
    expect(await find("flaky")).toEqual(["alice/s1"]);
  });

  it("ages an entry by when its session was read, not by when the pass commits (decision 7 of 18)", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("hidden words") });
    const metadataKey = keys.metadata("alice", archiveId("alice", "trajectory", "s1"));
    const { indexer, find } = setup({ lagMs: 60_000 });
    await indexer.run();
    // A pass reads the session's metadata just before a tombstone's pointer write, and is
    // then slow: it commits after the tombstone landed and the lag has passed.
    let armed = false;
    let reached!: () => void;
    const read = new Promise<void>((resolve) => (reached = resolve));
    let landed!: () => void;
    const tombstoned = new Promise<void>((resolve) => (landed = resolve));
    const slowRead = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return async (key: string) => {
            const got = await target.get(key);
            if (armed && key === metadataKey) {
              armed = false;
              reached();
              await tombstoned;
            }
            return got;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Store;
    const slow = new Indexer({
      store: slowRead,
      index: (indexer as unknown as { index: SqliteIndex }).index,
      events: EVENTS,
      now: () => clock,
      ownerRefreshMs: 0,
      lagMs: 60_000,
    });
    let pass: Promise<unknown> = Promise.resolve();
    const between = beforePointer(async () => {
      armed = true;
      pass = slow.run();
      await read;
    });
    between.arm();
    await tombstone({
      store: between.store,
      owner: "alice",
      format: "trajectory",
      session_id: "s1",
      now: () => tick(),
    });
    tick(61_000);
    landed();
    await pass;
    // The slow pass read the session before the tombstone: the entry is read again.
    await indexer.run();
    expect(await find("hidden")).toEqual([]);
  });

  it("indexes correctly after a write failed between its entry and its pointer (decision 7 of 18)", async () => {
    const first = await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: log("original"),
    });
    const { indexer, find, warnings } = setup({ lagMs: 60_000 });
    await indexer.run();
    const failing = beforePointer(() => {
      throw new StoreError("injected: the pointer update failed");
    });
    const through = () =>
      new StoreSeshi({ store: failing.store, owner: "alice", formats, now: () => tick() });
    const chunk = line({ role: "user", content: "appended later", timestamp: ts });

    failing.arm();
    await expect(
      through().ingest({
        format: "trajectory",
        session_id: "s1",
        transcript: chunk,
        offset: first.bytes_total,
      }),
    ).rejects.toThrow(/injected/);
    // The entry names a trace the session does not list: the session is indexed as it is.
    expect(await indexer.run()).toMatchObject({ entries: 1, caught_up: true });
    expect(await find("appended")).toEqual([]);
    expect(await find("original")).toEqual(["alice/s1"]);
    // While the entry is young it is read again (its pointer may still move); once it is the
    // lag window behind the clock it is read a last time and settled.
    expect((await indexer.run()).entries).toBe(1);
    tick(61_000);
    expect((await indexer.run()).entries).toBe(1);
    expect((await indexer.run()).entries).toBe(0);
    expect(await find("original")).toEqual(["alice/s1"]);

    // A first publish that failed: an entry for a session with no metadata. Nothing is indexed.
    failing.arm();
    await expect(
      through().ingest({ format: "trajectory", session_id: "s2", transcript: log("ghostly") }),
    ).rejects.toThrow(/injected/);
    expect((await indexer.run()).caught_up).toBe(true);
    expect(await find("ghostly")).toEqual([]);

    // The resends land and are indexed.
    await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: chunk,
      offset: first.bytes_total,
    });
    await db().ingest({ format: "trajectory", session_id: "s2", transcript: log("ghostly") });
    await indexer.run();
    expect(await find("appended")).toEqual(["alice/s1"]);
    expect(await find("ghostly")).toEqual(["alice/s2"]);
    expect(warnings).toEqual([]);
  });

  it("sees two tombstones and two visibility changes made in one millisecond (decision 8 of 18)", async () => {
    for (const id of ["s1", "s2", "s3", "s4"]) {
      await db().ingest({ format: "trajectory", session_id: id, transcript: log(`topic${id}`) });
    }
    const { index, indexer, find } = setup();
    await indexer.run();
    const instant = new Date(clock.getTime() + 1000);
    const base = { store, owner: "alice", format: "trajectory", now: () => instant };
    await tombstone({ ...base, session_id: "s1" });
    await tombstone({ ...base, session_id: "s2" });
    await setVisibility({ ...base, session_id: "s3", visibility: "owner" });
    await setVisibility({ ...base, session_id: "s4", visibility: "owner" });
    tick(2000);
    expect(await indexer.run()).toMatchObject({ entries: 4, removed: 2, indexed: 2 });
    expect(await find("topics1 OR topics2")).toEqual([]);
    for (const id of ["s3", "s4"]) {
      expect(index.session("alice", archiveId("alice", "trajectory", id))?.visibility).toBe(
        "owner",
      );
    }
    expect((await indexer.run()).entries).toBe(0);
  });

  it("pages through a long feed within a budget, and is ready only once caught up", async () => {
    for (let i = 0; i < 7; i++) {
      await db().ingest({
        format: "trajectory",
        session_id: `s${i}`,
        transcript: log(`topic${i}`),
      });
    }
    const { index, indexer, find } = setup({ pageSize: 2, budget: 3 });
    const first = await indexer.run();
    expect(first).toMatchObject({ more: true, caught_up: false });
    expect((await index.state()).ready_at).toBeUndefined();
    const all = await indexer.catchUp();
    expect(all.caught_up).toBe(true);
    expect((await index.state()).ready_at).toBeDefined();
    expect(await find("topic6")).toEqual(["alice/s6"]);
    expect((await index.state()).sessions).toBe(7);
  });

  it("compacts when a pass stops at its budget, and leaves the rest of the upkeep to one that finishes", async () => {
    for (let i = 0; i < 7; i++) {
      await db().ingest({ format: "trajectory", session_id: `s${i}`, transcript: log(`t${i}`) });
    }
    const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
    const upkeep: string[] = [];
    const writer = new Proxy(index, {
      get(target, prop) {
        if (prop === "compact" || prop === "maintain") {
          return async () => {
            upkeep.push(prop);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const indexer = new Indexer({
      store,
      index: writer,
      events: EVENTS,
      now: () => clock,
      ownerRefreshMs: 0,
      pageSize: 2,
      budget: 3,
    });
    expect(await indexer.run()).toMatchObject({ more: true });
    expect(upkeep).toEqual(["compact"]);
    expect((await indexer.catchUp()).caught_up).toBe(true);
    expect(upkeep.at(-1)).toBe("maintain");
    expect(upkeep.filter((u) => u === "maintain")).toHaveLength(1);
  });

  it("adds a continuation written by a clock behind the one that wrote the session", async () => {
    // Two API instances (or a laptop in local mode) stamp updated_at with clocks that
    // disagree: the continuation's metadata says it is older than what it extends.
    const first = await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: log("start the migration"),
    });
    const { indexer, find } = setup();
    await indexer.run();
    const behind = new Date(clock.getTime() - 400);
    await db("alice", () => behind).ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: line({ role: "user", content: "skewed continuation", timestamp: ts }),
      offset: first.bytes_total,
    });
    const archive = archiveId("alice", "trajectory", "s1");
    const metadata = await readMetadata(store, "alice", archive);
    expect(metadata?.traces).toHaveLength(2);
    expect(await indexer.run()).toMatchObject({ indexed: 1 });
    expect(await find("skewed")).toEqual(["alice/s1"]);
  });

  it("skips objects it cannot decode, warns, and still catches up", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("alpha") });
    await db().ingest({ format: "trajectory", session_id: "s2", transcript: log("beta") });
    await db("bob").ingest({ format: "trajectory", session_id: "s3", transcript: log("gamma") });
    const garbage = new TextEncoder().encode("{not json");
    // s1's trace and s3's metadata are corrupt.
    const a1 = archiveId("alice", "trajectory", "s1");
    const m1 = await readMetadata(store, "alice", a1);
    await store.put(keys.trace("alice", a1, m1?.head as string), garbage);
    await store.put(keys.metadata("bob", archiveId("bob", "trajectory", "s3")), garbage);
    const { index, indexer, find, warnings } = setup();
    const run = await indexer.run();
    expect(run.caught_up).toBe(true);
    expect((await index.state()).ready_at).toBeDefined();
    expect(await find("beta")).toEqual(["alice/s2"]);
    expect(await find("alpha OR gamma")).toEqual([]);
    expect(warnings.some((w) => w.includes("could not be read"))).toBe(true);
    expect(warnings.some((w) => w.includes("metadata cannot be read"))).toBe(true);
  });

  it("writes nothing from a run the index was reset under, and starts over", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("alpha") });
    await db("bob").ingest({ format: "trajectory", session_id: "s2", transcript: log("beta") });
    const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
    let resetDuringList = true;
    // Another process sharing the file rebuilds it while this run is reading a feed.
    const racing: Store = {
      ...store,
      url: store.url,
      get: (key) => store.get(key),
      put: (key, body, options) => store.put(key, body, options),
      stat: (key) => store.stat(key),
      delete: (key, options) => store.delete(key, options),
      list: async (prefix, options) => {
        const page = await store.list(prefix, options);
        if (resetDuringList && prefix === keys.changes("alice")) {
          resetDuringList = false;
          index.reset();
        }
        return page;
      },
    };
    const indexer = new Indexer({
      store: racing,
      index,
      events: EVENTS,
      now: () => clock,
      ownerRefreshMs: 0,
    });
    const first = await indexer.run();
    expect(first).toMatchObject({ more: true, caught_up: false, indexed: 0 });
    expect((await index.cursors(await index.generation())).get("alice")).toBeUndefined();
    expect((await index.state()).ready_at).toBeUndefined();
    const second = await indexer.run();
    expect(second).toMatchObject({ caught_up: true, indexed: 2 });
  });

  it("starts each owner from its cursor as it reaches it, which another process may have moved", async () => {
    // Bob's two sessions are further apart than the lag window: once his cursor is past the
    // second, the first's key is no longer remembered as seen.
    await db("bob").ingest({ format: "trajectory", session_id: "b1", transcript: log("first") });
    tick(10 * 60_000);
    await db("bob").ingest({ format: "trajectory", session_id: "b2", transcript: log("second") });
    await db("alice").ingest({ format: "trajectory", session_id: "a1", transcript: log("third") });
    const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
    const options = { index, events: EVENTS, now: () => clock, ownerRefreshMs: 0 };
    // Another process sharing the file runs a whole pass while this one reads alice's feed.
    const other = new Indexer({ store, ...options });
    let raced = false;
    const racing: Store = {
      ...store,
      url: store.url,
      get: (key) => store.get(key),
      put: (key, body, putOptions) => store.put(key, body, putOptions),
      stat: (key) => store.stat(key),
      delete: (key, deleteOptions) => store.delete(key, deleteOptions),
      list: async (prefix, listOptions) => {
        if (!raced && prefix === keys.changes("alice")) {
          raced = true;
          expect((await other.run()).indexed).toBe(3);
        }
        return store.list(prefix, listOptions);
      },
    };
    const run = await new Indexer({ store: racing, ...options }).run();
    // Nothing is read again: bob's feed starts after the cursor the other process moved.
    expect(run).toMatchObject({ caught_up: true, entries: 0, indexed: 0 });
  });

  it("skips entries it cannot read or that name no session", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("alpha") });
    const unreadable = keys.change(
      "alice",
      "2026-11-14T09:01:00.000Z",
      archiveId("alice", "trajectory", "s1"),
      "00000000",
      "tombstone",
      null,
    );
    await store.put(unreadable, new TextEncoder().encode("{not json"));
    // A key of the old layout (no archive id or suffix) is not a change key: never read.
    await store.put(
      `${keys.changes("alice")}20261114T090100.000Z-tombstone.json`,
      new TextEncoder().encode("{not json either"),
    );
    const bogus: Omit<ChangeEntry, "schema"> = {
      kind: "published",
      at: "2026-11-14T09:02:00.000Z",
      owner: "alice",
      archive_id: archiveId("alice", "trajectory", "ghost"),
      session_id: "ghost",
      format: "trajectory",
      content_hash: "f".repeat(64),
      writer: { kind: "local", principal: "alice", source_id: "upload" },
    };
    await appendChange(store, bogus as ChangeEntry);
    const { indexer, find, warnings } = setup();
    const run = await indexer.run();
    expect(run.caught_up).toBe(true);
    expect(await find("alpha")).toEqual(["alice/s1"]);
    expect(warnings.some((w) => w.includes("unreadable change entry"))).toBe(true);
  });

  it("without a bound on bytes, reads 32 change entries and plans 32 sessions at once, with at most 32 reads in flight", async () => {
    await sessions(40, 4);
    const reads = metered();
    const { indexer } = gathering(0, reads.store, undefined, 0, FEED_PAGE);
    expect(await indexer.run()).toMatchObject({ caught_up: true, indexed: 40 });
    // 160 entries, then 40 sessions: 32 metadata reads, then their 128 trace reads, 32 at once.
    expect(reads.peak).toEqual({ entry: 32, metadata: 32, trace: 32, all: READS_AT_ONCE });
    expect(reads.count.trace).toBe(160);
  });

  it("with a bound on bytes, plans a session uploaded in parts once, with others beside it", async () => {
    await sessions(40, 4);
    const reads = metered();
    const { indexer } = setup({}, reads.store);
    expect(await indexer.run()).toMatchObject({ caught_up: true, indexed: 40 });
    // Four entries name each session, and one step takes them all.
    expect(reads.count).toEqual({ entry: 160, metadata: 40, trace: 160 });
    expect(reads.peak.metadata).toBe(MAX_BYTES_STEP);
  });

  it("plans the sessions a commit refused 32 at once, within the same 32 reads", async () => {
    await sessions(40, 4);
    const reads = metered();
    const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
    let refuse = true;
    const writer = new Proxy(index, {
      get(target, prop) {
        if (prop === "commit") {
          return async (page: PageCommit) => {
            const result = await target.commit(page);
            if (!refuse || page.updates.length === 0) return result;
            refuse = false;
            reads.reset();
            return { ...result, refused: page.updates.map((u) => u.session.archive_id) };
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const indexer = new Indexer({
      store: reads.store,
      index: writer,
      events: EVENTS,
      now: () => clock,
    });
    expect(await indexer.run()).toMatchObject({ caught_up: true, indexed: 40 });
    expect(refuse).toBe(false);
    // The refused sessions' traces were read for the first plan, so only metadata is read again.
    expect(reads.peak).toEqual({ entry: 0, metadata: 32, trace: 0, all: 32 });
    expect(reads.count.metadata).toBe(40);
  });

  it("reads a page again when planning a refused session fails, instead of skipping it", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("raced") });
    let failMetadata = false;
    const reads = metered((key) => {
      if (failMetadata && key.endsWith("/metadata.json")) {
        failMetadata = false;
        throw new StoreError("read: 503 SlowDown");
      }
    });
    const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
    let race = true;
    // Another process writes the session first, as read later (here, a removal), so the index
    // refuses this pass's update. Then the replan's metadata read fails.
    const writer = new Proxy(index, {
      get(target, prop) {
        if (prop === "commit") {
          return async (page: PageCommit) => {
            if (race && page.updates.length > 0) {
              race = false;
              await target.commit({
                generation: page.generation,
                owner: page.owner,
                updates: [],
                removals: page.updates.map((u) => ({
                  archive: u.session.archive_id,
                  read_at: (u.read_at ?? 0) + 1,
                  scrub: false,
                })),
                feed: [],
                seen: [],
                cursor: undefined,
                forgetBefore: 0,
              });
              failMetadata = true;
            }
            return target.commit(page);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const indexer = new Indexer({
      store: reads.store,
      index: writer,
      events: EVENTS,
      now: () => tick(),
    });
    await expect(indexer.run()).rejects.toThrow("503 SlowDown");
    expect(race).toBe(false);
    expect(await finder(index)("raced")).toEqual([]);
    // The cursor and the keys seen stayed where they were, so the next pass reads the page again.
    expect(await indexer.run()).toMatchObject({ caught_up: true, indexed: 1 });
    expect(await finder(index)("raced")).toEqual(["alice/s1"]);
  });

  it("lets every read in flight settle before a failed pass rejects, and starts none after", async () => {
    await sessions(40, 4);
    let fail = true;
    const reads = metered((key) => {
      if (fail && key.includes("/trace.")) {
        fail = false;
        throw new StoreError("read: 503 SlowDown");
      }
    });
    const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
    const indexer = new Indexer({ store: reads.store, index, events: EVENTS, now: () => clock });
    await expect(indexer.run()).rejects.toThrow("503 SlowDown");
    expect(reads.inFlight).toBe(0);
    const started = reads.started;
    await new Promise((done) => setTimeout(done, 30));
    expect(reads.started).toBe(started);
    // The next pass starts from a quiet store, and indexes everything within the same cap.
    reads.reset();
    expect(await indexer.run()).toMatchObject({ caught_up: true, indexed: 40 });
    expect(reads.peak.all).toBe(READS_AT_ONCE);
  });

  it("starts no read anywhere in the pass once one fails, and rejects with that first failure", async () => {
    await sessions(40, 8);
    let failedAt: number | undefined;
    let later = 0;
    const reads = metered(async (key) => {
      if (!key.includes("/trace.")) return;
      if (failedAt === undefined) {
        failedAt = reads.started;
        throw new StoreError("read: 503 SlowDown");
      }
      // A sibling in flight answers after the failure, and fails differently: it is let finish,
      // and its failure is not the one reported.
      await new Promise((done) => setTimeout(done, 50));
      later++;
      throw new StoreError("a later failure");
    });
    const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
    const indexer = new Indexer({ store: reads.store, index, events: EVENTS, now: () => clock });
    await expect(indexer.run()).rejects.toThrow("503 SlowDown");
    expect(later).toBeGreaterThan(0);
    expect(reads.started).toBe(failedAt);
    expect(reads.inFlight).toBe(0);
  });

  it("stops at once when aborted, without marking the index ready", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("alpha") });
    const { index, indexer } = setup();
    const controller = new AbortController();
    controller.abort();
    const run = await indexer.run(controller.signal);
    expect(run.caught_up).toBe(false);
    expect((await index.state()).ready_at).toBeUndefined();
  });

  it("reads the owners again after a while, and at once while there are none", async () => {
    const index = new SqliteIndex({ path: MEMORY_INDEX, deployment: "d", events: EVENTS });
    const indexer = new Indexer({
      store,
      index,
      events: EVENTS,
      now: () => clock,
      ownerRefreshMs: 60_000,
    });
    expect((await indexer.run()).owners).toBe(0);
    await db("alice").ingest({ format: "trajectory", session_id: "s1", transcript: log("one") });
    expect((await indexer.run()).owners).toBe(1);
    await db("bob").ingest({ format: "trajectory", session_id: "s2", transcript: log("two") });
    expect((await indexer.run()).owners).toBe(1);
    tick(61_000);
    expect(await indexer.run()).toMatchObject({ owners: 2, indexed: 1 });
    indexer.forgetOwners();
  });

  it("gathers a build's pages into commits of the records the index asks for, each session once", async () => {
    const first = await db().ingest({
      format: "trajectory",
      session_id: "s0",
      transcript: log("alpha start"),
    });
    for (let i = 1; i < 9; i++) {
      await db().ingest({
        format: "trajectory",
        session_id: `s${i}`,
        transcript: log(`topic${i}`),
      });
    }
    // Sessions named again on later pages: a continuation, a replace and a tombstone.
    await db().ingest({
      format: "trajectory",
      session_id: "s0",
      transcript: line({ role: "user", content: "epsilon continued", timestamp: ts }),
      offset: first.bytes_total,
    });
    await db().ingest({
      format: "trajectory",
      session_id: "s1",
      transcript: log("beta rewritten"),
      replace: true,
    });
    await tombstone({ store, owner: "alice", format: "trajectory", session_id: "s2" });
    await db("bob").ingest({ format: "trajectory", session_id: "b1", transcript: log("delta") });

    /** A build whose index asks for `records` per commit (0: one page per commit). */
    const build = async (records: number) => {
      const { index, indexer, commits } = gathering(records);
      expect((await indexer.catchUp()).caught_up).toBe(true);
      const find = finder(index);
      const found = await Promise.all(
        ["alpha", "epsilon", "beta", "topic1", "topic2", "topic8", "delta"].map(find),
      );
      const { sessions, events } = await index.state();
      return { commits, result: { found, sessions, events } };
    };

    const paged = await build(0);
    const gathered = await build(1_000_000);
    const some = await build(10);
    // Six pages of alice's twelve entries and one of bob's, against one commit each, with every
    // session in it once.
    expect(paged.commits).toHaveLength(7);
    expect(gathered.commits).toEqual(["alice:9", "bob:1"]);
    expect(some.commits.length).toBeGreaterThan(2);
    expect(some.commits.length).toBeLessThan(7);
    expect(gathered.result).toEqual(paged.result);
    expect(some.result).toEqual(paged.result);
    expect(paged.result.found).toEqual([
      ["alice/s0"],
      ["alice/s0"],
      ["alice/s1"],
      [],
      [],
      ["alice/s8"],
      ["bob/b1"],
    ]);
  });

  it("with a bound on bytes, commits part of a page of long sessions once it holds them", async () => {
    // Small sessions: each page is still its own commit, searchable at once.
    for (let i = 0; i < 6; i++) {
      await db().ingest({
        format: "trajectory",
        session_id: `small${i}`,
        transcript: log(`s${i}`),
      });
    }
    const small = gathering(0, store, undefined, 1 << 20);
    await small.indexer.catchUp();
    expect(small.commits).toEqual(["alice:2", "alice:2", "alice:2"]);
    expect(await small.find("s5")).toEqual(["alice/small5"]);

    // Long sessions, past the bytes two at a time: one page of 64 entries is read one entry at
    // a time (each is more than a quarter of the bytes) and committed once the batch reaches
    // the bytes, so no commit holds more than one session past them, and all are found.
    for (let i = 0; i < 40; i++) {
      await db("bob").ingest({
        format: "trajectory",
        session_id: `long${i}`,
        transcript: log(`long${i} ${"word ".repeat(1000)}`),
      });
    }
    const long = gathering(0, store, undefined, 40_000, 64);
    await long.indexer.catchUp();
    const bob = long.commits.filter((c) => c.startsWith("bob:")).map((c) => Number(c.slice(4)));
    expect(bob).toEqual(Array.from({ length: 20 }, () => 2));
    for (const i of [0, 17, 39]) expect(await long.find(`long${i}`)).toEqual([`bob/long${i}`]);
    // Read again, nothing is planned twice: every entry was marked read with its commit.
    const before = long.commits.length;
    await long.indexer.catchUp();
    expect(long.commits.slice(before).filter((c) => c !== "bob:0" && c !== "alice:0")).toEqual([]);
  });

  it("builds a SQLite index in bounded commits, and goes on from the last one after a failure", async () => {
    // Sixteen sessions of about 3 MB of text, on one page of the feed: with its copies, each
    // counts about 9 MB toward the 32 MiB a commit holds.
    const text = "word ".repeat(DEFAULT_SEARCH_MAX_CHARS.user / 5);
    const long = Array.from({ length: 96 }, (_, i) =>
      line({ role: "user", content: `turn${i} ${text}`, timestamp: ts }),
    ).join("");
    const traces = new Set<string>();
    for (let i = 0; i < 16; i++) {
      const session_id = `long${i}`;
      await db().ingest({
        format: "trajectory",
        session_id,
        transcript: log(`topic${i}`) + long,
      });
      const archive = archiveId("alice", "trajectory", session_id);
      const head = (await readMetadata(store, "alice", archive))?.head as string;
      traces.add(keys.trace("alice", archive, head));
    }

    const { reading, reads } = watched({ counted: traces });
    const { index, indexer, find } = setup({}, reading);
    const commits: number[] = [];
    let full = true;
    const commit = index.commit.bind(index);
    index.commit = async (page) => {
      if (full && commits.length === 2) throw new Error("disk I/O error");
      commits.push(page.updates.length);
      return commit(page);
    };
    await expect(indexer.catchUp()).rejects.toThrow("disk I/O error");
    // What was committed stays, and the cursor is at the last session of it.
    const kept = commits.reduce((n, c) => n + c, 0);
    expect(kept).toBeGreaterThan(0);
    expect((await index.state()).sessions).toBe(kept);
    const entries = (await store.list(keys.changes("alice"), { limit: 100 })).keys;
    const generation = await index.generation();
    expect((await index.cursors(generation)).get("alice")).toBe(entries[kept - 1]);

    // Tried again, only the sessions not committed are read, and none is missing.
    full = false;
    reads.count = 0;
    expect((await indexer.catchUp()).caught_up).toBe(true);
    expect(reads.count).toBe(16 - kept);
    expect(commits.reduce((n, c) => n + c, 0)).toBe(16);
    // One commit held all sixteen before.
    expect(Math.max(...commits)).toBeLessThanOrEqual(5);
    for (let i = 0; i < 16; i++) expect(await find(`topic${i}`)).toEqual([`alice/long${i}`]);
  });

  it("with a bound on bytes, stops a pass at its budget part way through a page", async () => {
    // One page of 10 long sessions, committed two at a time: a budget of 4 entries ends the
    // pass after two commits, mid-page, and the next pass reads on from there.
    for (let i = 0; i < 10; i++) {
      await db("bob").ingest({
        format: "trajectory",
        session_id: `long${i}`,
        transcript: log(`long${i} ${"word ".repeat(1000)}`),
      });
    }
    const { indexer, commits, find } = gathering(0, store, 4, 40_000, 64);
    expect(await indexer.run()).toMatchObject({ more: true, caught_up: false });
    expect(commits).toEqual(["bob:2", "bob:2"]);
    expect((await indexer.catchUp()).caught_up).toBe(true);
    for (let i = 0; i < 10; i++) expect(await find(`long${i}`)).toEqual([`bob/long${i}`]);
  });

  it("with a bound on bytes, reads long sessions that follow short ones a few at a time", async () => {
    // Twenty short sessions grow the step to its most (MAX_BYTES_STEP), then long ones follow
    // on the same page: no commit holds more than that many of them.
    for (let i = 0; i < 20; i++) {
      await db("carol").ingest({
        format: "trajectory",
        session_id: `tiny${i}`,
        transcript: log(`t${i}`),
      });
    }
    for (let i = 0; i < 24; i++) {
      await db("carol").ingest({
        format: "trajectory",
        session_id: `big${i}`,
        transcript: log(`big${i} ${"word ".repeat(20_000)}`),
      });
    }
    const mixed = gathering(0, store, undefined, 400_000, 64);
    await mixed.indexer.catchUp();
    const carol = mixed.commits
      .filter((c) => c.startsWith("carol:"))
      .map((c) => Number(c.slice(6)));
    expect(carol.reduce((n, c) => n + c, 0)).toBe(44);
    // Each long session is about a fifth of the bytes (its text cut at 32 KB, counted three
    // times). The commit they start in holds the short sessions and at most MAX_BYTES_STEP
    // long ones; the step then shrinks to one, and each later commit holds about five.
    expect(carol[0]).toBeLessThanOrEqual(20 + MAX_BYTES_STEP);
    expect(carol[0]).toBeGreaterThan(20);
    expect(carol.slice(1).every((c) => c <= 5)).toBe(true);
    expect(await mixed.find("big23")).toEqual(["carol/big23"]);
  });

  it("plans a session named again on a later page of a gathered commit from its metadata then", async () => {
    const first = await db().ingest({
      format: "trajectory",
      session_id: "s0",
      transcript: log("alpha start"),
    });
    for (let i = 1; i < 4; i++) {
      await db().ingest({
        format: "trajectory",
        session_id: `s${i}`,
        transcript: log(`topic${i}`),
      });
    }
    // s0 is continued while the indexer reads the second page: its entry is on the third.
    const { reading } = watched({
      nth: 2,
      hook: async () => {
        await db().ingest({
          format: "trajectory",
          session_id: "s0",
          transcript: line({ role: "user", content: "epsilon late", timestamp: ts }),
          offset: first.bytes_total,
        });
      },
    });
    const { indexer, commits, find } = gathering(1_000_000, reading);
    expect(await indexer.run()).toMatchObject({ caught_up: true, entries: 5 });
    expect(commits).toEqual(["alice:4"]);
    expect(await find("epsilon")).toEqual(["alice/s0"]);
    expect(await indexer.run()).toMatchObject({ entries: 0, indexed: 0 });
  });

  it("reads each trace once in a gathered batch, however many of its pages name the session", async () => {
    const archive = await continued(12);
    const metadata = await readMetadata(store, "alice", archive);
    const traces = new Set(
      metadata?.traces.map((t) => keys.trace("alice", archive, t.content_hash)),
    );
    expect(traces.size).toBe(13);
    // Seven pages name s0. Planned again on each from nothing (the index holds nothing of it
    // during a build), it would read its 13 traces seven times.
    const { reading, reads } = watched({ counted: traces });
    const { indexer, commits, find } = gathering(1_000_000, reading);
    expect(await indexer.run()).toMatchObject({ caught_up: true, entries: 13 });
    expect(commits).toEqual(["alice:1"]);
    expect(reads.count).toBe(13);
    expect(await find("part11")).toEqual(["alice/s0"]);
  });

  it("reads a session's traces again in a gathered batch after a page replaces it", async () => {
    await db().ingest({
      format: "trajectory",
      session_id: "s0",
      transcript: log("hunter2secret leaked"),
    });
    for (let i = 1; i < 4; i++) {
      await db().ingest({
        format: "trajectory",
        session_id: `s${i}`,
        transcript: log(`topic${i}`),
      });
    }
    const archive = archiveId("alice", "trajectory", "s0");
    // A redaction backfill while the indexer reads the second page: the trace is rewritten in
    // place, under the same hash, and the replacing entry lands on the third (F2.5).
    const backfill = async () => {
      const hash = (await readMetadata(store, "alice", archive))?.head as string;
      const key = keys.trace("alice", archive, hash);
      const trace = gunzipJson<Trace>((await getBytes(store, key)) as Uint8Array);
      trace.events = trace.events.map((e) =>
        e.role === "user" ? { ...e, text: "[redacted] leaked" } : e,
      );
      await store.put(key, gzipJsonDeterministic(trace));
      await appendChange(store, {
        kind: "published",
        at: tick().toISOString(),
        owner: "alice",
        archive_id: archive,
        session_id: "s0",
        format: "trajectory",
        content_hash: hash,
        writer: { kind: "admin", principal: "admin", source_id: "redaction" },
        owner_basis: "verified",
        replace: true,
        reason: "redacted",
      });
    };
    const { reading } = watched({ nth: 2, hook: backfill });
    const { indexer, commits, find } = gathering(1_000_000, reading);
    expect(await indexer.run()).toMatchObject({ caught_up: true, entries: 5 });
    expect(commits).toEqual(["alice:4"]);
    expect(await find("hunter2secret")).toEqual([]);
    expect(await find("leaked")).toEqual(["alice/s0"]);
  });

  it("commits a gathered batch at the pass's budget of entries, when its records stay few", async () => {
    // Every entry names s0 again, so the batch's records stay at one session's however many
    // pages it gathers.
    await continued(9);
    const { indexer, commits, find } = gathering(1_000_000, store, 4);
    expect(await indexer.run()).toMatchObject({ more: true, entries: 4 });
    expect(commits).toEqual(["alice:1"]);
    expect((await indexer.catchUp()).caught_up).toBe(true);
    expect(await find("part8")).toEqual(["alice/s0"]);
  });

  it("shares one run between callers", async () => {
    await db().ingest({ format: "trajectory", session_id: "s1", transcript: log("alpha") });
    const { indexer } = setup();
    const [a, b] = await Promise.all([indexer.run(), indexer.run()]);
    expect(a).toBe(b);
  });
});

describe("currentTraces", () => {
  it("starts at the last whole trace", () => {
    const t = (h: string, continuation?: boolean) => ({
      content_hash: h,
      created_at: ts,
      records: 1,
      ...(continuation ? { continuation: { from_record: 1, prefix_sha256: h } } : {}),
    });
    const metadata = { traces: [t("a"), t("b", true), t("c"), t("d", true), t("e", true)] };
    expect(currentTraces(metadata as never)).toEqual(["c", "d", "e"]);
    expect(currentTraces({ traces: [] } as never)).toEqual([]);
  });
});

describe("tracesFrom", () => {
  it("reads from the replacing trace on, or the session as it is now once that trace is gone", () => {
    const t = (h: string, continuation?: boolean) => ({
      content_hash: h,
      created_at: ts,
      records: 1,
      ...(continuation ? { continuation: { from_record: 1, prefix_sha256: h } } : {}),
    });
    // A fork's backfilled trace keeps its continuation, and later chunks continue it.
    const metadata = { traces: [t("r", true), t("s", true)] };
    expect(tracesFrom(metadata as never, "r")).toEqual(["r", "s"]);
    expect(tracesFrom({ traces: [t("c"), t("d", true)] } as never, "gone")).toEqual(["c", "d"]);
  });
});

describe("searchableEvents", () => {
  it("points assistant text said alongside tool calls at the record's first event", () => {
    const trace = {
      records: [
        { role: "meta", source: "x" },
        { role: "user", content: "go", timestamp: ts },
        {
          role: "assistant",
          content: "Running both.",
          timestamp: ts,
          tool_calls: [
            { id: "a", name: "Read", args: "{}" },
            { id: "b", name: "Bash", args: "{}" },
          ],
        },
        { role: "tool", tool_call_id: "a", content: "x", timestamp: ts },
        { role: "assistant", content: null, timestamp: ts },
        { role: "assistant", content: "All done.", timestamp: "bad" },
      ],
      events: [
        { index: 0, role: "user", text: "go", timestamp: ts },
        { index: 1, role: "tool_call", text: "Read {}", timestamp: ts, tool_name: "Read" },
        { index: 2, role: "tool_call", text: "Bash {}", timestamp: ts, tool_name: "Bash" },
        { index: 3, role: "tool_result", text: "x", timestamp: ts },
        { index: 4, role: "assistant", text: "All done.", timestamp: null },
      ],
    };
    const all = searchableEvents("h", trace as never, new Set(EVENTS));
    expect(all.map((e) => [e.role, e.event_index, e.seq, e.text])).toEqual([
      ["user", 0, 0, "go"],
      ["tool_call", 1, 1, "Read {}"],
      ["tool_call", 2, 2, "Bash {}"],
      ["assistant", 4, 4, "All done."],
      ["assistant", 1, 1, "Running both."],
    ]);
    expect(all[3]?.timestamp).toBeUndefined();
    expect(searchableEvents("h", trace as never, new Set(["user"] as const))).toHaveLength(1);
  });
});

describe("indexedCalls", () => {
  it("flattens usage, reads times as epoch ms, and keeps the first of a repeated id", () => {
    expect(
      indexedCalls("h", [
        {
          id: "a",
          model: "m",
          started_at: "2026-11-01T10:00:00Z",
          ended_at: "not a time",
          usage: { input_tokens: 5, total_tokens: 9.7, reasoning_tokens: Number.NaN },
          error: "overloaded",
        },
        { id: "a", model: "second" },
        { id: "", model: "no id" },
        { id: "b" },
      ]),
    ).toEqual([
      {
        content_hash: "h",
        call_id: "a",
        model: "m",
        started_at: Date.parse("2026-11-01T10:00:00Z"),
        input_tokens: 5,
        total_tokens: 9,
        error: "overloaded",
      },
      { content_hash: "h", call_id: "b" },
    ]);
    expect(indexedCalls("h", undefined)).toEqual([]);
  });

  it("keeps the cost of a call whose model has a price", () => {
    const call = {
      id: "a",
      model: pricedModels()[0] as string,
      usage: { input_tokens: 1_000, output_tokens: 100 },
    };
    const [row] = indexedCalls("h", [call]);
    expect(row?.cost_usd).toBeGreaterThan(0);
    expect(row?.cost_usd).toBe(callCost(call));
  });
});
