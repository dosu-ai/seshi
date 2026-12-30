/** What only the LanceDB index does: the query compiler and its escaping, prefixes, generations
 * built beside the live one, the scrub, the caps, read-only readers, and crash repair. The
 * behaviour it shares with SQLite is in conformance.test.ts. */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, Index, MatchQuery, makeArrowTable, Operator, Query } from "@lancedb/lancedb";
import { BUILTIN_FORMATS, FormatRegistry } from "@seshi/formats";
import { DEFAULT_SEARCH_MAX_CHARS, type EventRole, type Trace } from "@seshi/model";
import { StoreSeshi, tombstone } from "@seshi/pipeline";
import {
  type BackendQuery,
  type IndexedSession,
  type IndexOptions,
  type IndexStore,
  IndexUnavailable,
  LOCAL_VIEWER,
  parseQuery,
  SearchQueryError,
  SearchService,
  type SessionUpdate,
} from "@seshi/search";
import {
  appendChange,
  archiveId,
  changeStamp,
  FsStore,
  getBytes,
  gunzipJson,
  gzipJsonDeterministic,
  keys,
  readMetadata,
  type Store,
} from "@seshi/store";
import { Field, Schema, Utf8 } from "apache-arrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lanceIndex } from "./index";
import {
  COMMIT_STEPS,
  type CommitStep,
  LANCE_SCHEMA,
  type LanceIndexOptions,
  openLanceIndex,
} from "./lance";
import {
  compileMatch,
  filterSql,
  ftsColumns,
  likeLiteral,
  matchesTree,
  needsCheck,
  PREFIX_MAX,
  prefixesOf,
  sqlString,
} from "./query";
import { releaseFreedMemory } from "./trim";

const H = (n: number) => n.toString(16).padStart(64, "0");
const EVENTS: readonly EventRole[] = ["user", "assistant", "tool_call"];
const tree = (q: string) => parseQuery(q).match;

vi.mock("./trim", { spy: true });

describe("the LanceDB query compiler", () => {
  it("quotes every filter value, and refuses control characters", () => {
    expect(sqlString("it's")).toBe("'it''s'");
    expect(sqlString("a\\")).toBe("'a\\'");
    expect(sqlString("' OR '1'='1")).toBe("''' OR ''1''=''1'");
    expect(likeLiteral("50%_a\\b")).toBe("50\\%\\_a\\\\b");
    for (const bad of ["a\nb", "a\u0000", "\u007f", "tab\there"]) {
      expect(() => sqlString(bad)).toThrow(SearchQueryError);
    }
    const where = filterSql({
      viewer: { everything: false, own: ["o'brien"], canRead: () => true },
      repo: "x%'",
      labels: { k: "v'" },
      since: 5,
    });
    expect(where).toBe(
      "(visibility = 'org' OR owner IN ('o''brien')) AND (lower(repo) = lower('x%''') OR lower(repo) LIKE lower('%/x\\%''') ESCAPE '\\') AND array_has_all(labels, ['k=v''']) AND coalesce(ts, session_updated) >= to_timestamp_millis(5)",
    );
    expect(() => filterSql({ viewer: LOCAL_VIEWER, since: 1.5 })).toThrow(SearchQueryError);
    expect(filterSql({ viewer: LOCAL_VIEWER, owners: [] })).toBeNull();
    expect(
      filterSql({ viewer: { ...LOCAL_VIEWER, everything: false, own: [], ownOnly: true } }),
    ).toBeNull();
  });

  it("puts plain words in one AND match, and uses a boolean query only for more", () => {
    expect(compileMatch(tree("error test"))).toEqual({
      match: "error test",
      column: "text",
      and: true,
    });
    expect(compileMatch(tree('"flaky checkout"'))).toEqual({
      phrase: "flaky checkout",
      column: "text",
    });
    expect(compileMatch(tree("deploy rollback OR revert -staging src/app.ts"))).toEqual({
      bool: [
        ["must", { match: "deploy", column: "text", and: true }],
        [
          "must",
          {
            bool: [
              ["should", { match: "rollback", column: "text" }],
              ["should", { match: "revert", column: "text" }],
            ],
          },
        ],
        ["must", { phrase: "src app ts", column: "text" }],
        ["must_not", { match: "staging", column: "text" }],
      ],
    });
  });

  it("finds a prefix's candidates by its first letters, and leaves a negated one to the check", () => {
    expect(compileMatch(tree("Déplo*"))).toEqual({ match: "deplo", column: "text_prefix" });
    expect(compileMatch(tree("deploymentpipeline*"))).toEqual({
      match: "deploymentpipeline".slice(0, PREFIX_MAX),
      column: "text_prefix",
    });
    expect(compileMatch(tree('"run the dep"*'))).toEqual({
      bool: [
        ["must", { phrase: "run the", column: "text" }],
        ["must", { match: "dep", column: "text_prefix" }],
      ],
    });
    expect(compileMatch(tree("the -dep*"))).toEqual({ match: "the", column: "text", and: true });
    expect(needsCheck(tree("the -dep*"))).toBe(true);
    expect(needsCheck(tree("the -dep"))).toBe(false);
    expect(() => compileMatch(tree("d*"))).toThrow(SearchQueryError);
  });

  it("names the full-text indexes a query reads, and no other", () => {
    const columns = (q: string) => ftsColumns(compileMatch(tree(q)));
    expect(columns("common")).toEqual(["text"]);
    expect(columns('common "a phrase" OR other')).toEqual(["text"]);
    // A prefix alone finds its candidates in `text_prefix`, and reads nothing of `text`.
    expect(columns("com*")).toEqual(["text_prefix"]);
    expect(columns("com* OR unrel*")).toEqual(["text_prefix"]);
    // A negated prefix is left to the check, so it reads no index.
    expect(columns("common -unrel*")).toEqual(["text"]);
    expect(columns("common com*")).toEqual(["text", "text_prefix"]);
    expect(columns('"a phra"*')).toEqual(["text", "text_prefix"]);
  });

  it("checks a record against the whole tree, word by word after folding", () => {
    expect(matchesTree("we will Déploy it", tree("deplo*"))).toBe(true);
    expect(matchesTree("delta pepper", tree("dep*"))).toBe(false);
    expect(matchesTree("the deployer", tree('"the deploy"*'))).toBe(true);
    expect(matchesTree("deploy the", tree('"the deploy"*'))).toBe(false);
    expect(matchesTree("deploy staging", tree("deplo* -stag*"))).toBe(false);
    expect(matchesTree("pepper", tree("pepper OR deplo*"))).toBe(true);
  });

  it("writes out each word's prefixes, folded", () => {
    expect(prefixesOf("Déploy it, déploy x")).toBe("de dep depl deplo deploy it");
    expect(prefixesOf("abcdefghijkl").split(" ").at(-1)).toBe("abcdefghijkl".slice(0, PREFIX_MAX));
  });

  it("does not rely on the ngram tokenizer, which on 0.41.0 indexes only a value's first word", async () => {
    // If this starts failing, LanceDB indexes every word's prefixes itself, and text_prefix
    // could go back to the ngram index the design first chose.
    const dir = mkdtempSync(join(tmpdir(), "seshi-lance-ngram-"));
    try {
      const db = await connect(dir);
      const schema = new Schema([
        new Field("id", new Utf8(), false),
        new Field("p", new Utf8(), false),
      ]);
      const table = await db.createEmptyTable("t", schema);
      await table.add(makeArrowTable([{ id: "1", p: "hello deploy" }], { schema }));
      await table.createIndex("p", {
        config: Index.fts({
          baseTokenizer: "ngram",
          ngramMinLength: 2,
          ngramMaxLength: 12,
          prefixOnly: true,
        }),
      });
      const find = async (q: string) =>
        (
          await table
            .query()
            .fullTextSearch(new MatchQuery(q, "p", { operator: Operator.And }))
            .toArray()
        ).length;
      expect(await find("hel")).toBe(1);
      expect(await find("dep")).toBe(0);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function session(n: number, fields: Partial<IndexedSession> = {}): IndexedSession {
  return {
    owner: "alice",
    archive_id: H(n),
    format: "claude-code",
    session_id: `s${n}`,
    visibility: "org",
    updated_at: "2026-11-14T09:00:00.000Z",
    traces: [H(100 + n)],
    event_count: 0,
    ...fields,
  };
}

function replace(n: number, texts: string[], fields: Partial<IndexedSession> = {}): SessionUpdate {
  const s = session(n, fields);
  return {
    session: s,
    events: texts.map((text, i) => ({
      content_hash: s.traces[0] as string,
      event_index: i,
      seq: i,
      role: "user",
      text,
      chars: text.length,
    })),
    replace: true,
    read_at: 1,
  };
}

/** Every file under `dir` that holds `needle`. */
function filesHolding(dir: string, needle: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (readFileSync(path).includes(needle)) out.push(path);
    }
  };
  walk(dir);
  return out;
}

describe("LanceIndex", () => {
  let dir: string;
  let uri: string;
  let clock: number;
  const opened: IndexStore[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "seshi-lance-"));
    uri = join(dir, "index");
    clock = Date.parse("2026-11-14T12:00:00.000Z");
  });
  afterEach(async () => {
    for (const index of opened.splice(0)) await index.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function open(
    options: Partial<LanceIndexOptions> = {},
    index: Partial<IndexOptions> = {},
  ): Promise<IndexStore & { scrub(signal: AbortSignal): Promise<void> }> {
    const opening = await openLanceIndex(
      { uri, readConsistency: 0, now: () => clock, ...options },
      { deployment: "d1", events: EVENTS, ...index },
    );
    opened.push(opening);
    return opening;
  }

  async function commit(
    index: IndexStore,
    updates: SessionUpdate[],
    removals = [] as {
      archive: string;
      read_at: number;
      scrub: boolean;
    }[],
  ) {
    return index.commit({
      generation: await index.generation(),
      owner: "alice",
      updates,
      removals,
      feed: [],
      seen: [],
      cursor: undefined,
      forgetBefore: 0,
    });
  }

  async function pass(index: IndexStore) {
    return index.passDone(await index.generation(), new Date(clock).toISOString());
  }

  const names = async (index: IndexStore, q: string, extra: Partial<BackendQuery> = {}) =>
    (
      await index.query({
        match: tree(q),
        viewer: LOCAL_VIEWER,
        sort: "relevance",
        limit: 20,
        offset: 0,
        matches: 1,
        ...extra,
      })
    ).hits.map((h) => h.session.session_id);

  it("builds a new generation beside the live one, which answers until it has caught up", async () => {
    const index = await open();
    await commit(index, [replace(1, ["old words"])]);
    await pass(index);
    const live = (await index.state()).generation;
    const gen = await index.reset();
    expect(await index.state()).toMatchObject({
      generation: live,
      ready_at: "2026-11-14T12:00:00.000Z",
      building: { generation: gen },
    });
    await commit(index, [replace(2, ["new words"])]);
    await index.readThrough(gen, "2026-11-14T11:00:00.000Z");
    // Still the old generation's answers.
    expect(await names(index, "words")).toEqual(["s1"]);
    expect((await index.state()).building?.read_through).toBe("2026-11-14T11:00:00.000Z");
    expect(await pass(index)).toBe(true);
    expect(await index.state()).toMatchObject({ generation: gen, sessions: 1, events: 1 });
    expect((await index.state()).building).toBeUndefined();
    expect(await names(index, "words")).toEqual(["s2"]);
    // The old generation stays for readers still on it, then goes.
    expect(existsSync(join(uri, live))).toBe(true);
    await index.maintain(new AbortController().signal);
    expect(filesHolding(uri, "old words")).not.toEqual([]);
    clock += 16 * 60_000;
    await index.maintain(new AbortController().signal);
    expect(filesHolding(uri, "old words")).toEqual([]);
  });

  it("rebuilds beside the live generation for a new role, and stops answering for a dropped one", async () => {
    const reopen = async (events: readonly EventRole[]) => {
      for (const index of opened.splice(0)) await index.close();
      return open({}, { events });
    };
    const first = await open();
    await commit(first, [replace(1, ["kept words"])]);
    await pass(first);
    const live = (await first.state()).generation;
    // More roles: the live generation holds nothing it should not, and keeps answering.
    const wider = await reopen([...EVENTS, "reasoning"]);
    expect(await wider.state()).toMatchObject({ generation: live, building: {} });
    expect(await names(wider, "kept")).toEqual(["s1"]);
    // Fewer: it holds records no longer indexed, so searches wait for the new one, as for a
    // first build, and the old one is dropped after the grace.
    const narrower = await reopen(["user"]);
    const state = await narrower.state();
    expect(state.generation).not.toBe(live);
    expect(state.ready_at).toBeUndefined();
    expect(state.building).toBeUndefined();
    expect(await names(narrower, "kept")).toEqual([]);
    clock += 16 * 60_000;
    await narrower.maintain(new AbortController().signal);
    expect(filesHolding(uri, "kept words")).toEqual([]);
    await expect(open({}, { deployment: "d2", events: ["user"] })).rejects.toThrow(
      /belongs to deployment d1/,
    );
  });

  it("rebuilds beside the live generation when a role's cap changes", async () => {
    const first = await open();
    await commit(first, [replace(1, ["capped words"])]);
    await pass(first);
    const live = (await first.state()).generation;
    for (const index of opened.splice(0)) await index.close();
    const recapped = await open(
      {},
      { max_chars: { ...DEFAULT_SEARCH_MAX_CHARS, tool_result: 4096 } },
    );
    expect(await recapped.state()).toMatchObject({ generation: live, building: {} });
    expect(await names(recapped, "capped")).toEqual(["s1"]);
  });

  it("rebuilds a generation written under the first schema beside it, and keeps it tidy meanwhile", async () => {
    const first = await open({ optimizeEvery: 0 });
    await commit(first, [replace(1, ["schema one words"])]);
    await pass(first);
    const old = (await first.state()).generation;
    for (const index of opened.splice(0)) await index.close();
    // What seshi 0.29 wrote: no `llm_calls` table, and a config without caps.
    const db = await connect(join(uri, old));
    await db.dropTable("llm_calls");
    db.close();
    const root = await connect(uri);
    const meta = await root.openTable("meta");
    await meta
      .mergeInsert("key")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute([
        {
          key: `${old}.config`,
          value: JSON.stringify({
            schema: "seshi/search-lance/1",
            events: JSON.stringify([...EVENTS].sort()),
          }),
        },
      ]);
    meta.close();
    root.close();
    const index = await open({ optimizeEvery: 0, scrubEvery: 0, grace: 0 });
    const state = await index.state();
    expect(state).toMatchObject({ generation: old, stale_schema: "seshi/search-lance/1" });
    expect(state.ready_at).toBeUndefined();
    const gen = state.building?.generation as string;
    expect(gen).toBeDefined();
    // The worker's housekeeping runs over both generations, the old one without `llm_calls`.
    await commit(index, [replace(2, ["schema two words"])]);
    await index.maintain(new AbortController().signal);
    await commit(index, [], [{ archive: H(2), read_at: 9, scrub: true }]);
    await index.maintain(new AbortController().signal);
    await commit(index, [replace(3, ["schema two again"])]);
    expect(await pass(index)).toBe(true);
    expect(await index.state()).toMatchObject({ generation: gen, sessions: 1 });
    expect((await index.state()).stale_schema).toBeUndefined();
    expect(await names(index, "schema")).toEqual(["s3"]);
    expect(LANCE_SCHEMA).toBe("seshi/search-lance/4");
  });

  it("starts answering from another scope only once it has caught up", async () => {
    const first = await open({}, { scope: "alice" });
    await commit(first, [replace(1, ["scoped words"])]);
    await pass(first);
    await first.close();
    opened.length = 0;
    const other = await open({}, { scope: "bob" });
    expect((await other.state()).ready_at).toBeUndefined();
    expect(await names(other, "scoped")).toEqual([]);
  });

  it("lets a read-only instance read, and never write", async () => {
    const reader = await open({ readOnly: true });
    expect(await reader.state()).toMatchObject({ sessions: 0, generation: "" });
    expect(existsSync(join(uri, "meta.lance"))).toBe(false);
    const writer = await open();
    await commit(writer, [replace(1, ["shared words"])]);
    await pass(writer);
    expect(await names(reader, "shared")).toEqual(["s1"]);
    expect((await reader.state()).ready_at).toBeDefined();
    await reader.maintain(new AbortController().signal);
  });

  /** Set `meta` keys behind the index's back, as another process (or a bug) would. */
  async function tamper(values: Record<string, string>) {
    const db = await connect(uri);
    const meta = await db.openTable("meta");
    await meta
      .mergeInsert("key")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute(Object.entries(values).map(([key, value]) => ({ key, value })));
    meta.close();
  }

  it("rebuilds on a read-only process's request, in the worker alone (F10.8)", async () => {
    const worker = await open();
    await commit(worker, [replace(1, ["old words"])]);
    await pass(worker);
    const live = (await worker.state()).generation;
    const cli = await open({ readOnly: true });
    await (cli as IndexStore & { requestRebuild(): Promise<void> }).requestRebuild();
    // The request is all it wrote: no generation is being built yet.
    expect(await worker.state()).toMatchObject({
      generation: live,
      requested: { rebuild: "2026-11-14T12:00:00.000Z" },
    });
    expect((await worker.state()).building).toBeUndefined();
    await worker.maintain(new AbortController().signal);
    const state = await worker.state();
    expect(state.requested).toBeUndefined();
    expect(state.generation).toBe(live);
    const gen = state.building?.generation as string;
    expect(gen).toBeDefined();
    expect(await names(cli, "old")).toEqual(["s1"]);
    await commit(worker, [replace(1, ["old words"])]);
    expect(await pass(worker)).toBe(true);
    expect((await cli.state()).generation).toBe(gen);
    expect(await names(cli, "old")).toEqual(["s1"]);
  });

  it("never makes live a generation in the trash, nor drops the live one", async () => {
    const index = await open({ grace: 0 });
    await commit(index, [replace(1, ["kept words"])]);
    await pass(index);
    const live = (await index.state()).generation;
    const gen = await index.reset();
    await commit(index, [replace(2, ["other words"])]);
    // Another writer (the race the request replaced) put both in the trash.
    await tamper({
      trash: JSON.stringify([
        { gen, at: 0 },
        { gen: live, at: 0 },
      ]),
    });
    expect(await pass(index)).toBe(false);
    expect((await index.state()).generation).toBe(live);
    clock += 1;
    await index.maintain(new AbortController().signal);
    // The live generation was kept, and still answers; the trashed build is gone.
    expect(await names(index, "kept")).toEqual(["s1"]);
    expect(existsSync(join(uri, live))).toBe(true);
    expect(filesHolding(uri, "other words")).toEqual([]);
    expect(await index.state()).toMatchObject({ generation: live, ready_at: expect.any(String) });
    expect((await index.state()).building).toBeUndefined();
    expect(await index.generation()).toBe(live);
  });

  it("keeps a scrub request made while a scrub runs for the next pass", async () => {
    const index = await open({ scrubEvery: 0, grace: 0 });
    await commit(index, [replace(1, ["zebra words"])]);
    await pass(index);
    await (index as IndexStore & { requestScrub(): Promise<void> }).requestScrub();
    // Another request lands while the scrub copies a table, after it read what asked for it.
    const inner = index as unknown as { createTable: (...a: unknown[]) => Promise<unknown> };
    const createTable = inner.createTable.bind(index);
    let once = false;
    inner.createTable = async (...args) => {
      if (!once) {
        once = true;
        clock += 1_000;
        await tamper({ scrub_requested: new Date(clock).toISOString() });
      }
      return createTable(...args);
    };
    await index.maintain(new AbortController().signal);
    expect((await index.state()).requested).toEqual({ scrub: "2026-11-14T12:00:01.000Z" });
  });

  /** The tables of the live generation. */
  async function tables(index: IndexStore): Promise<string[]> {
    const db = await connect(join(uri, (await index.state()).generation));
    const names = await db.tableNames([]);
    db.close();
    return names;
  }

  it("drops a failed scrub's copy, keeps indexing and optimizing, and tries again later", async () => {
    let failing = true;
    const tried: string[] = [];
    const index = await open({
      scrubEvery: 0,
      grace: 0,
      optimizeEvery: 0,
      beforeScrubStep: (step, table) => {
        tried.push(`${step} ${table}`);
        // Part-way: after the copy of events holds every row.
        if (failing && step === "index" && table === "events") {
          throw new Error("Resources exhausted: injected\nCaused by: more");
        }
      },
    });
    await commit(index, [replace(1, ["zebrasecret leaked"]), replace(2, ["zebra keeper"])]);
    await pass(index);
    await commit(index, [], [{ archive: H(1), read_at: 5, scrub: true }]);
    await pass(index);
    const before = await tables(index);
    const due = "2026-11-14T12:00:00.000Z";

    // Thrown once the pass is done, so the job's run records it, whole.
    await expect(index.maintain(new AbortController().signal)).rejects.toThrow(
      "Resources exhausted: injected\nCaused by: more",
    );
    expect(tried).toEqual(["copy events", "index events"]);
    // The copy is gone, and nothing was switched: the old text is still in the files.
    expect(await tables(index)).toEqual(before);
    expect(filesHolding(uri, "zebrasecret")).not.toEqual([]);
    expect((await index.state()).scrub_failed).toEqual({
      at: due,
      error: "Resources exhausted: injected",
      failures: 1,
      retry_at: "2026-11-14T13:00:00.000Z",
      due_since: due,
    });

    // Until then, each pass indexes and optimizes as usual, and tries no scrub.
    clock += 60_000;
    await commit(index, [replace(3, ["giraffe later"])]);
    await pass(index);
    const events = await (await connect(join(uri, await index.generation()))).openTable("events");
    expect((await events.indexStats("text_idx"))?.numUnindexedRows).toBe(1);
    await index.maintain(new AbortController().signal);
    await events.checkoutLatest();
    expect((await events.indexStats("text_idx"))?.numUnindexedRows).toBe(0);
    expect(tried).toHaveLength(2);
    expect(await names(index, "giraffe")).toEqual(["s3"]);

    // At the retry time it fails again, waits twice as long, and the pass still optimizes.
    clock = Date.parse("2026-11-14T13:00:00.000Z");
    await commit(index, [replace(4, ["okapi later"])]);
    await pass(index);
    await expect(index.maintain(new AbortController().signal)).rejects.toThrow(/injected/);
    expect(tried).toHaveLength(4);
    await events.checkoutLatest();
    expect((await events.indexStats("text_idx"))?.numUnindexedRows).toBe(0);
    events.close();
    expect((await index.state()).scrub_failed).toMatchObject({
      failures: 2,
      retry_at: "2026-11-14T15:00:00.000Z",
    });
    expect(await tables(index)).toEqual(before);

    // A scrub asked for after the failure runs on the next pass, and clears it.
    failing = false;
    clock += 1_000;
    await (index as IndexStore & { requestScrub(): Promise<void> }).requestScrub();
    await index.maintain(new AbortController().signal);
    const state = await index.state();
    expect(state.scrub_failed).toBeUndefined();
    expect(state.requested).toBeUndefined();
    clock += 1;
    await index.maintain(new AbortController().signal);
    expect(filesHolding(uri, "zebrasecret")).toEqual([]);
    expect(await names(index, "zebra")).toEqual(["s2"]);
    expect(await names(index, "giraffe")).toEqual(["s3"]);
  });

  it("records a scrub that stopped part-way, and drops the copy it left", async () => {
    let scrubs = 0;
    const index = await open({
      scrubEvery: 0,
      grace: 0,
      optimizeEvery: 0,
      beforeScrubStep: (step) => {
        if (step === "copy") scrubs++;
      },
    });
    await commit(index, [replace(1, ["zebrasecret leaked"]), replace(2, ["zebra keeper"])]);
    await pass(index);
    await commit(index, [], [{ archive: H(1), read_at: 5, scrub: true }]);
    await pass(index);
    const before = await tables(index);
    // A worker killed while it copied events (out of memory): `meta` says a scrub runs, and
    // its copy is there, named nowhere.
    const db = await connect(join(uri, await index.generation()));
    const orphan = await db.createTable("events_k1lled0", [{ id: "x", text: "zebrasecret" }]);
    orphan.close();
    db.close();
    // Its last beat 40 minutes ago: past SCRUB_STALE.
    await tamper({
      scrub_started_at: "2026-11-14T11:10:00.000Z",
      scrub_beat_at: "2026-11-14T11:20:00.000Z",
    });
    expect(await tables(index)).toContain("events_k1lled0");

    await expect(index.maintain(new AbortController().signal)).rejects.toThrow(/did not finish/);
    // Recorded, and not tried again at once: it would only be killed again.
    expect(scrubs).toBe(0);
    expect(await tables(index)).toEqual(before);
    expect((await index.state()).scrub_failed).toMatchObject({
      error: expect.stringMatching(/scrub started at 2026-11-14T11:10:00.000Z did not finish/),
      failures: 1,
      retry_at: "2026-11-14T13:00:00.000Z",
    });
    await commit(index, [replace(3, ["giraffe later"])]);
    await pass(index);
    expect(await names(index, "giraffe")).toEqual(["s3"]);

    clock = Date.parse("2026-11-14T13:00:00.000Z");
    await index.maintain(new AbortController().signal);
    expect(scrubs).toBeGreaterThan(0);
    expect((await index.state()).scrub_failed).toBeUndefined();
    clock += 1;
    await index.maintain(new AbortController().signal);
    expect(filesHolding(uri, "zebrasecret")).toEqual([]);
  });

  it("leaves another worker's running scrub, and its copy, alone until its beat stops", async () => {
    let scrubs = 0;
    const index = await open({
      scrubEvery: 0,
      grace: 0,
      optimizeEvery: 0,
      beforeScrubStep: (step) => {
        if (step === "copy") scrubs++;
      },
    });
    await commit(index, [replace(1, ["zebrasecret leaked"]), replace(2, ["zebra keeper"])]);
    await pass(index);
    await commit(index, [], [{ archive: H(1), read_at: 5, scrub: true }]);
    await pass(index);
    // A rolling deploy: the old worker is copying events, and beat a minute ago.
    const db = await connect(join(uri, await index.generation()));
    const running = await db.createTable("events_0therw0", [{ id: "x", text: "zebrasecret" }]);
    running.close();
    db.close();
    await tamper({
      scrub_started_at: "2026-11-14T11:55:00.000Z",
      scrub_beat_at: "2026-11-14T11:59:00.000Z",
    });

    await index.maintain(new AbortController().signal);
    expect(scrubs).toBe(0);
    expect(await tables(index)).toContain("events_0therw0");
    expect((await index.state()).scrub_failed).toBeUndefined();

    // Its beat stops: it was killed, so its copy goes and the failure is recorded.
    clock += 31 * 60_000;
    await expect(index.maintain(new AbortController().signal)).rejects.toThrow(/did not finish/);
    expect(await tables(index)).not.toContain("events_0therw0");
    expect((await index.state()).scrub_failed).toMatchObject({ failures: 1 });
  });

  it("drops its copy and records no failure when stopped part-way", async () => {
    const controller = new AbortController();
    const index = await open({
      scrubEvery: 0,
      grace: 0,
      beforeScrubStep: (step) => {
        if (step === "copy") controller.abort();
      },
    });
    await commit(index, [replace(1, ["zebrasecret leaked"]), replace(2, ["zebra keeper"])]);
    await pass(index);
    await commit(index, [], [{ archive: H(1), read_at: 5, scrub: true }]);
    await pass(index);
    const before = await tables(index);

    await index.maintain(controller.signal);
    expect(await tables(index)).toEqual(before);
    expect((await index.state()).scrub_failed).toBeUndefined();
    expect(filesHolding(uri, "zebrasecret")).not.toEqual([]);

    // Not taken for a scrub that stopped part-way: the next pass scrubs.
    const next = await open({ scrubEvery: 0, grace: 0 });
    await next.maintain(new AbortController().signal);
    clock += 1;
    await next.maintain(new AbortController().signal);
    expect(filesHolding(uri, "zebrasecret")).toEqual([]);
    expect(await names(next, "zebra")).toEqual(["s2"]);
  });

  it("keeps a copy that meta already names when the switch to it then fails", async () => {
    let failing = true;
    const index = await open({
      scrubEvery: 0,
      grace: 0,
      beforeScrubStep: (step, table) => {
        // As if the write to `meta` landed and its reply timed out.
        if (failing && step === "switched" && table === "events") {
          throw new Error("timed out after the write");
        }
      },
    });
    await commit(index, [replace(1, ["zebrasecret leaked"]), replace(2, ["zebra keeper"])]);
    await pass(index);
    await commit(index, [], [{ archive: H(1), read_at: 5, scrub: true }]);
    await pass(index);

    await expect(index.maintain(new AbortController().signal)).rejects.toThrow(/timed out/);
    // The live events table is the copy, and it is still there.
    expect(await names(index, "zebra")).toEqual(["s2"]);
    expect(await names(index, "kee*")).toEqual(["s2"]);
    expect((await index.state()).scrub_failed).toMatchObject({
      error: "timed out after the write",
    });

    failing = false;
    clock = Date.parse("2026-11-14T13:00:00.000Z");
    await index.maintain(new AbortController().signal);
    clock += 1;
    await index.maintain(new AbortController().signal);
    expect((await index.state()).scrub_failed).toBeUndefined();
    expect(filesHolding(uri, "zebrasecret")).toEqual([]);
    expect(await names(index, "zebra")).toEqual(["s2"]);
  });

  it("caps the records it scores, says so, and looks back from now for a recent page", async () => {
    const index = await open({ maxScoredRows: 3, maxRecentRows: 3 });
    const day = 86_400_000;
    await commit(index, [
      replace(1, ["capword one"], { updated_at: new Date(clock - 40 * day).toISOString() }),
      replace(2, ["capword two"], { updated_at: new Date(clock - 20 * day).toISOString() }),
      replace(3, ["capword three"], { updated_at: new Date(clock - 3 * day).toISOString() }),
      replace(4, ["capword four"], { updated_at: new Date(clock - 2 * 3600_000).toISOString() }),
      replace(5, ["capword five"], { updated_at: new Date(clock - 3600_000).toISOString() }),
    ]);
    await pass(index);
    const capped = await index.query({
      match: tree("capword"),
      viewer: LOCAL_VIEWER,
      sort: "relevance",
      limit: 20,
      offset: 0,
      matches: 0,
    });
    expect(capped).toMatchObject({ total: 3, capped: true });
    const recent = await index.query({
      match: tree("capword"),
      viewer: LOCAL_VIEWER,
      sort: "recent",
      limit: 2,
      offset: 0,
      matches: 0,
    });
    expect(recent.hits.map((h) => h.session.session_id)).toEqual(["s5", "s4"]);
    // The window's count stands in for a capped search: still a lower bound.
    expect(recent).toMatchObject({ total: 2, capped: true });
  });

  it("fills a recent page from before the largest window that did not reach the cap", async () => {
    const index = await open({ maxRecentRows: 3 });
    const day = 86_400_000;
    const ago = (ms: number) => new Date(clock - ms).toISOString();
    await commit(index, [
      replace(1, ["fillword"], { updated_at: ago(3600_000) }),
      replace(2, ["fillword"], { updated_at: ago(3 * day) }),
      // Older, and better scored: the capped search alone would hold only these.
      replace(3, ["fillword fillword fillword"], { updated_at: ago(45 * day) }),
      replace(4, ["fillword fillword fillword"], { updated_at: ago(50 * day) }),
      replace(5, ["fillword fillword fillword"], { updated_at: ago(60 * day) }),
      replace(6, ["fillword fillword fillword"], { updated_at: ago(70 * day) }),
    ]);
    await pass(index);
    const page = await index.query({
      match: tree("fillword"),
      viewer: LOCAL_VIEWER,
      sort: "recent",
      limit: 4,
      offset: 0,
      matches: 0,
    });
    const found = page.hits.map((h) => h.session.session_id);
    expect(found.slice(0, 2)).toEqual(["s1", "s2"]);
    expect(found).toHaveLength(4);
    expect(page.capped).toBe(true);
  });

  it("keeps a build's scalar indexes current before its text is indexed", async () => {
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const index = await open({
      buildOptimizeRows: 2,
      log: {
        info: (l) => logs.info.push(l),
        warn: (l) => logs.warn.push(l),
        error: (l) => logs.error.push(l),
      },
    });
    await commit(index, [replace(1, ["one"]), replace(2, ["two"]), replace(3, ["three"])]);
    const events = await (await connect(join(uri, await index.generation()))).openTable("events");
    expect((await events.indexStats("id_idx"))?.numUnindexedRows).toBe(0);
    expect(await events.indexStats("text_idx")).toBeUndefined();
    expect(logs.info).toHaveLength(1);
    expect(logs.info[0]).toMatch(/trigger=build scope=all versions_advanced=0 build_rows=\d+/);
    expect(logs.info[0]).not.toContain("unindexed_rows=");
    events.close();
  });

  it("writes a page's events in merges of at most mergeRows, all of them kept", async () => {
    const index = await open({ mergeRows: 2 });
    const db = await connect(join(uri, await index.generation()));
    const events = await db.openTable("events");
    const before = await events.version();
    await commit(index, [replace(1, ["one a", "one b", "one c"]), replace(2, ["two a", "two b"])]);
    await events.checkoutLatest();
    // 5 events in slices of 2: three merges, three versions.
    expect((await events.version()) - before).toBeGreaterThanOrEqual(3);
    expect(await events.countRows()).toBe(5);
    // Written again, nothing is doubled.
    await commit(index, [replace(1, ["one a", "one b", "one c"])]);
    await events.checkoutLatest();
    expect(await events.countRows()).toBe(5);
    events.close();
  });

  it("slices a page's merges by bytes too: long events take more merges than short ones", async () => {
    const versions = async (texts: string[]) => {
      const index = await open({ mergeBytes: 2048 });
      const db = await connect(join(uri, await index.generation()));
      const events = await db.openTable("events");
      const before = await events.version();
      await commit(index, [replace(1, texts)]);
      await events.checkoutLatest();
      const merged = (await events.version()) - before;
      expect(await events.countRows()).toBe(texts.length);
      events.close();
      return merged;
    };
    const short = await versions(["a", "b", "c", "d"]);
    // Each about 1,500 bytes: one to a merge of 2,048.
    const long = await versions(["a", "b", "c", "d"].map((w) => w.repeat(1500)));
    expect(long - short).toBeGreaterThanOrEqual(3);
  });

  it("asks the indexer to gather commits by bytes", async () => {
    expect(await (await open({})).batchBytes?.("g")).toBe(32 * 1024 * 1024);
    expect(await (await open({ batchBytes: 0 })).batchBytes?.("g")).toBe(0);
  });

  it("indexes a scrub's copy in parts, and leaves no row unindexed", async () => {
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const index = await open({
      scrubEvery: 0,
      grace: 0,
      scrubPartRows: 2,
      log: {
        info: (l) => logs.info.push(l),
        warn: (l) => logs.warn.push(l),
        error: (l) => logs.error.push(l),
      },
    });
    // One commit each, so the copy reads them as several batches.
    for (const n of [1, 2, 3, 4, 5]) {
      await commit(index, [replace(n, [`zebra${n} one`, `zebra${n} two`])]);
    }
    await pass(index);
    await commit(index, [], [{ archive: H(1), read_at: 5, scrub: true }]);
    await pass(index);
    const db = await connect(join(uri, await index.generation()));
    const optimized: number[] = [];
    const inner = index as unknown as { createTable: (...a: unknown[]) => Promise<unknown> };
    const createTable = inner.createTable.bind(index);
    inner.createTable = async (...args) => {
      const table = (await createTable(...args)) as { optimize: (o: unknown) => Promise<unknown> };
      const optimize = table.optimize.bind(table);
      table.optimize = async (o) => {
        optimized.push(await (table as unknown as { countRows(): Promise<number> }).countRows());
        return optimize(o);
      };
      return table;
    };
    await index.maintain(new AbortController().signal);
    // events: indexed over its first part, then extended part by part.
    expect(optimized.length).toBeGreaterThan(1);
    expect(logs.info.some((l) => /trigger=scrub table=events_/.test(l))).toBe(true);
    const copy = (await db.tableNames([])).find((n) => n.startsWith("events_")) as string;
    const events = await db.openTable(copy);
    expect(await events.countRows()).toBe(8);
    for (const { name } of await events.listIndices()) {
      expect({ name, unindexed: (await events.indexStats(name))?.numUnindexedRows }).toEqual({
        name,
        unindexed: 0,
      });
    }
    events.close();
    db.close();
    for (const n of [2, 3, 4, 5]) expect(await names(index, `zebra${n}`)).toEqual([`s${n}`]);
    expect(await names(index, "zebra1")).toEqual([]);
  });

  it("scrubs removed text out of its files, and keeps answering", async () => {
    const index = await open({ scrubEvery: 0, grace: 0 });
    await commit(index, [
      {
        ...replace(1, ["zebrasecret leaked"]),
        llm_calls: [{ content_hash: H(101), call_id: "c", error: "zebrasecret in an error" }],
      },
      replace(2, ["zebra keeper"]),
    ]);
    await pass(index);
    await commit(index, [], [{ archive: H(1), read_at: 5, scrub: true }]);
    await pass(index);
    expect(await names(index, "zebrasecret")).toEqual([]);
    // Deleted, but still in the files.
    expect(filesHolding(uri, "zebrasecret")).not.toEqual([]);
    await index.maintain(new AbortController().signal);
    expect(await names(index, "zebra")).toEqual(["s2"]);
    expect(await names(index, "kee*")).toEqual(["s2"]);
    // The copy is indexed as a whole, not row by row at the next optimize().
    const db = await connect(join(uri, await index.generation()));
    const copy = (await db.tableNames([])).find((n) => n.startsWith("events_")) as string;
    const events = await db.openTable(copy);
    for (const name of ["id_idx", "archive_id_idx", "text_idx", "text_prefix_idx"]) {
      expect({ name, unindexed: (await events.indexStats(name))?.numUnindexedRows }).toEqual({
        name,
        unindexed: 0,
      });
    }
    events.close();
    // The old tables go once the grace has passed.
    clock += 1;
    await index.maintain(new AbortController().signal);
    expect(filesHolding(uri, "zebrasecret")).toEqual([]);
    expect(await names(index, "zebra")).toEqual(["s2"]);
  });

  it("optimizes after a commit, at most every so often", async () => {
    const index = await open({ optimizeEvery: 60_000 });
    await commit(index, [replace(1, ["first"])]);
    await pass(index);
    await commit(index, [replace(2, ["second unindexed"])]);
    const gen = await index.generation();
    const events = await (await connect(join(uri, gen))).openTable("events");
    const unindexed = async () => (await events.indexStats("text_idx"))?.numUnindexedRows;
    expect(await unindexed()).toBe(1);
    await index.maintain(new AbortController().signal);
    await events.checkoutLatest();
    expect(await unindexed()).toBe(0);
    const version = await events.version();
    clock += 120_000;
    await index.maintain(new AbortController().signal);
    await events.checkoutLatest();
    expect(await events.version()).toBe(version);
    expect(await names(index, "second")).toEqual(["s2"]);
    events.close();
  });

  it("compacts early once uncompacted commits reach optimizeCommits, even before optimizeEvery", async () => {
    // Each replace commit writes 2 versions to events (delete + add), so 2 commits = 4 versions
    // (< 5) and the 3rd commit reaches 6 versions (>= 5).
    const index = await open({ optimizeEvery: 60 * 60_000, optimizeCommits: 5 });
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(new AbortController().signal); // initial optimize

    const gen = await index.generation();
    const events = await (await connect(join(uri, gen))).openTable("events");
    const unindexed = async () => {
      await events.checkoutLatest();
      return (await events.indexStats("text_idx"))?.numUnindexedRows;
    };

    // 2 commits (4 table versions): below threshold (5) and well before 1h -> does not compact yet
    await commit(index, [replace(2, ["commit two"])]);
    await commit(index, [replace(3, ["commit three"])]);
    await index.maintain(new AbortController().signal);
    expect(await unindexed()).toBe(2);

    // 3rd commit (6 table versions) reaches optimizeCommits -> compacts early without advancing clock
    await commit(index, [replace(4, ["commit four"])]);
    await index.maintain(new AbortController().signal);
    expect(await unindexed()).toBe(0);
    expect(await names(index, "four")).toEqual(["s4"]);
    events.close();
  });

  /** The rows of `gen`'s `events` its full-text index does not cover yet: 0 just after a
   * compaction. Reads the table a scrub switched to, when it has. */
  async function unindexedEvents(gen: string): Promise<number | undefined> {
    const name = readdirSync(join(uri, gen))
      .map((f) => f.replace(/\.lance$/, ""))
      .filter((f) => f === "events" || f.startsWith("events_"))
      .sort()
      .at(-1) as string;
    const events = await (await connect(join(uri, gen))).openTable(name);
    try {
      return (await events.indexStats("text_idx"))?.numUnindexedRows;
    } finally {
      events.close();
    }
  }

  it("counts commits after a scrub from its copy's versions, so the scrub never delays compaction", async () => {
    const signal = new AbortController().signal;
    const index = await open({ optimizeEvery: 60 * 60_000, optimizeCommits: 5 });
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(signal);
    // Take `events` well past the version the scrub's copy starts again from.
    for (let n = 2; n < 14; n++) {
      await commit(index, [replace(n, [`before ${n}`])]);
      await index.maintain(signal);
    }
    const gen = await index.generation();
    await index.scrub(signal);
    expect(await unindexedEvents(gen)).toBe(0);

    await commit(index, [replace(14, ["after one"])]);
    await commit(index, [replace(15, ["after two"])]);
    await index.maintain(signal);
    expect(await unindexedEvents(gen)).toBe(2);
    // The third commit takes the copy 6 versions past its own: compacted, an hour early.
    await commit(index, [replace(16, ["after three"])]);
    await index.maintain(signal);
    expect(await unindexedEvents(gen)).toBe(0);
    expect(await names(index, "three")).toEqual(["s16"]);
  });

  it("reads no table versions on a pass that committed nothing, and all of them after a restart", async () => {
    const signal = new AbortController().signal;
    const options = { optimizeEvery: 60 * 60_000, optimizeCommits: 5 };
    const index = await open(options);
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(signal);
    const gen = await index.generation();
    const probe = await (await connect(join(uri, gen))).openTable("events");
    const version = vi.spyOn(Object.getPrototypeOf(probe), "version");
    probe.close();
    try {
      for (let i = 0; i < 3; i++) await index.maintain(signal);
      expect(version).not.toHaveBeenCalled();

      // Below optimizeCommits: read once after the commits, then not again until another.
      await commit(index, [replace(2, ["two"])]);
      await commit(index, [replace(3, ["three"])]);
      await index.maintain(signal);
      expect(version).toHaveBeenCalled();
      version.mockClear();
      await index.maintain(signal);
      expect(version).not.toHaveBeenCalled();

      // A worker started now reads them once, and finds the commits the last one left.
      await commit(index, [replace(4, ["four"])]);
      const restarted = await open(options);
      await restarted.maintain(signal);
      expect(version).toHaveBeenCalled();
      expect(await unindexedEvents(gen)).toBe(0);
    } finally {
      version.mockRestore();
    }
  });

  it("compacts at a pass's budget what is due, and leaves a requested rebuild and scrub to maintain()", async () => {
    const signal = new AbortController().signal;
    const index = await open({ optimizeEvery: 60 * 60_000, optimizeCommits: 5 });
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(signal);
    const gen = await index.generation();
    await index.requestScrub?.();
    await index.requestRebuild?.();

    await commit(index, [replace(2, ["two"])]);
    await commit(index, [replace(3, ["three"])]);
    await index.compact?.(signal);
    expect(await unindexedEvents(gen)).toBe(2);
    await commit(index, [replace(4, ["four"])]);
    await index.compact?.(signal);
    expect(await unindexedEvents(gen)).toBe(0);

    const state = await index.state();
    expect(state.generation).toBe(gen);
    expect(state.building).toBeUndefined();
    expect(state.requested).toEqual({ rebuild: expect.any(String), scrub: expect.any(String) });
  });

  it("at its defaults, optimizes events once a few large passes are unindexed, and leaves a busy pass of small pages alone", async () => {
    const signal = new AbortController().signal;
    const logs: string[] = [];
    const index = await open({
      optimizeEvery: 5 * 60_000,
      log: { info: (l) => logs.push(l), warn: () => {}, error: () => {} },
    });
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(signal);
    const gen = await index.generation();
    logs.length = 0;

    // One busy pass of 10 small pages adds 20 versions to `events`: below optimize_commits (64),
    // and too few rows for optimize_rows (10,000), so it compacts nothing.
    for (let n = 2; n <= 11; n++) await commit(index, [replace(n, [`page ${n}`])]);
    clock += 15_000;
    await index.maintain(signal);
    expect(logs).toEqual([]);
    expect(await unindexedEvents(gen)).toBe(10);

    // Passes 15 s apart of 4,000 rows each: the third takes the unindexed rows past 10,000, and
    // `events` alone is optimized, minutes before the 5-minute timer.
    let compactedAtPass: number | undefined;
    for (let n = 1; n <= 3; n++) {
      clock += 15_000;
      const texts = Array.from({ length: 4_000 }, (_, i) => `large ${n} row ${i}`);
      await commit(index, [replace(100 + n, texts)]);
      await index.maintain(signal);
      if ((await unindexedEvents(gen)) === 0) {
        compactedAtPass = n;
        break;
      }
    }
    expect(compactedAtPass).toBe(3);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(
      /trigger=rows scope=events versions_advanced=\d+ unindexed_rows=12010 /,
    );
  });

  /** A worker that has caught up and compacted, holding one session, with its upkeep logs. */
  async function caughtUp(options: Partial<LanceIndexOptions> = {}) {
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const index = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      log: {
        info: (l) => logs.info.push(l),
        warn: (l) => logs.warn.push(l),
        error: (l) => logs.error.push(l),
      },
      ...options,
    });
    await commit(index, [replace(1, ["seed common"])]);
    await pass(index);
    await index.maintain(new AbortController().signal);
    logs.info.length = 0;
    return { index, logs, gen: await index.generation() };
  }

  /** Makes every `optimize()` of a table take `ms` on the worker's clock, or fail after it
   * with `fail`'s next error. */
  async function slowOptimize(gen: string, ms: number, fail: Error[] = []) {
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.optimize;
    const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: unknown,
      options,
    ) {
      clock += ms;
      const error = fail.shift();
      if (error) throw error;
      return original.call(this, options);
    });
    return () => {
      spy.mockRestore();
      events.close();
      db.close();
    };
  }

  it("compacts within a page of optimizeRows, without waiting for the pass to end", async () => {
    const signal = new AbortController().signal;
    const { index, logs, gen } = await caughtUp({ optimizeRows: 5 });
    // Pages of three rows, each followed by afterCommit() as the indexer calls it. A pass on a
    // busy feed is ten pages. Checked only at its end, all thirty rows would be unindexed.
    const unindexed: (number | undefined)[] = [];
    for (let n = 2; n <= 11; n++) {
      await commit(index, [replace(n, ["one", "two", "three"])]);
      await index.afterCommit?.(signal);
      unindexed.push(await unindexedEvents(gen));
    }
    expect(unindexed).toEqual([3, 0, 3, 0, 3, 0, 3, 0, 3, 0]);
    expect(logs.info).toHaveLength(5);
    for (const line of logs.info) {
      expect(line).toMatch(/trigger=rows scope=events versions_advanced=\d+ unindexed_rows=6 /);
    }
    expect(logs.warn).toEqual([]);
    // A generation still being built is left to commit()'s own count, and a reader does nothing.
    const reader = await open({ readOnly: true });
    await expect(reader.afterCommit?.(signal)).resolves.toBeUndefined();
  });

  it("compacts between pages only after three times as long as its last compaction took, and at a pass's end without waiting", async () => {
    const signal = new AbortController().signal;
    const { index, logs, gen } = await caughtUp({ optimizeRows: 2 });
    const restore = await slowOptimize(gen, 10_000);
    try {
      await commit(index, [replace(2, ["one", "two"])]);
      await index.afterCommit?.(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      expect(logs.info).toHaveLength(1);

      // The next pages are due by their rows at once, and wait 30 s. A pass still reading its
      // feed indexes meanwhile.
      await commit(index, [replace(3, ["three", "four"])]);
      await index.afterCommit?.(signal);
      clock += 29_999;
      await commit(index, [replace(4, ["five", "six"])]);
      await index.afterCommit?.(signal);
      expect(await unindexedEvents(gen)).toBe(4);
      expect(logs.info).toHaveLength(1);
      clock += 1;
      await index.afterCommit?.(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      expect(logs.info).toHaveLength(2);
      expect(logs.info[1]).toMatch(
        /trigger=rows scope=events versions_advanced=\d+ unindexed_rows=4 /,
      );

      // A pass that ends, or stops at its budget, compacts what is due as it always has.
      await commit(index, [replace(5, ["seven", "eight"])]);
      await index.afterCommit?.(signal);
      expect(await unindexedEvents(gen)).toBe(2);
      await index.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      await commit(index, [replace(6, ["nine", "ten"])]);
      await index.afterCommit?.(signal);
      expect(await unindexedEvents(gen)).toBe(2);
      await index.compact?.(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      expect(logs.info).toHaveLength(4);
      expect(logs.warn).toEqual([]);
    } finally {
      restore();
    }
  });

  it("logs a compaction that fails between pages without failing the pass, and waits for its retry", async () => {
    const signal = new AbortController().signal;
    // scanRows above optimizeRows, so a search finds the pages the failed compaction left.
    const { index, logs, gen } = await caughtUp({ optimizeRows: 2, scanRows: 10 });
    const restore = await slowOptimize(gen, 5_000, [new Error("bucket unreachable")]);
    try {
      await commit(index, [replace(2, ["one", "two"])]);
      await expect(index.afterCommit?.(signal)).resolves.toBeUndefined();
      expect(logs.error).toHaveLength(1);
      expect(logs.error[0]).toContain("search.lance compact failed");
      expect(logs.warn).toEqual([
        `search.lance compact deferred generation=${gen} error=bucket unreachable`,
      ]);
      expect(await unindexedEvents(gen)).toBe(2);
      expect(await names(index, "two")).toEqual(["s2"]);

      // It threw, so it waits for its retry: a minute, more than three times the 5 s it took.
      // Neither the next pages nor the pass's own upkeep run it sooner, though they commit more.
      await commit(index, [replace(3, ["three"])]);
      clock += 15_000;
      await index.afterCommit?.(signal);
      await index.maintain(signal);
      clock += 44_999;
      await index.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(3);
      expect(logs.error).toHaveLength(1);
      expect(logs.info).toEqual([]);
      clock += 1;
      await index.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      expect(logs.info).toHaveLength(1);
      expect(logs.info[0]).toMatch(/trigger=rows scope=events .* unindexed_rows=3 /);
      expect(logs.error).toHaveLength(1);
      expect(logs.warn).toHaveLength(1);
    } finally {
      restore();
    }
  });

  /** A page of `q`'s matches read by `from`: its sessions, sorted, and whether it is partial.
   * A page that reached the cap on scored rows (`maxScoredRows`) says so too: which of its
   * equally scored rows it kept is up to LanceDB's threads, so a test expecting every session
   * fails on that at once, whatever the machine. */
  const answer = async (from: IndexStore, q: string) => {
    const page = await from.query({
      match: tree(q),
      viewer: LOCAL_VIEWER,
      sort: "relevance",
      limit: 20,
      offset: 0,
      matches: 0,
    });
    return {
      ids: page.hits.map((h) => h.session.session_id).sort(),
      partial: page.partial === true,
      ...(page.capped ? { capped: true } : {}),
    };
  };

  it("by default scans a tail too small to start a compaction, and reads the index alone while one runs", async () => {
    const signal = new AbortController().signal;
    // Defaults: optimizeRows 10,000, and scanRows unset, so a search scans up to 9,999 rows.
    const { index, logs, gen } = await caughtUp({ optimizeCommits: 64 });
    const said: string[] = [];
    // "common" matches 10,001 rows here, and s3's one row scores the same as each of s2's: past
    // the default 10,000 scored rows, which tied row is left out follows the fragment layout.
    const reader = await open({
      readOnly: true,
      maxScoredRows: 20_000,
      log: { info: (l) => said.push(l), warn: () => {}, error: () => {} },
    });

    // 9,999 rows: too few to start a compaction, so neither the page nor the pass compacts, and
    // a search scans them and finds the session at once. One of them matches: with every one a
    // match, the search reached its cap of 10,000 scored rows, and the one cut from equally
    // scored rows was s3's when LanceDB ran on one thread.
    await commit(index, [
      replace(
        2,
        Array.from({ length: 9_999 }, (_, i) => (i === 0 ? "small common" : `small ${i}`)),
      ),
    ]);
    await index.afterCommit?.(signal);
    await index.maintain(signal);
    expect(logs.info).toEqual([]);
    expect(await unindexedEvents(gen)).toBe(9_999);
    expect(await answer(reader, "common")).toEqual({ ids: ["s1", "s2"], partial: false });
    expect(said).toEqual([]);

    // One more row reaches optimizeRows and starts a compaction. While it runs, a search reads
    // the index alone: fast, and partial until the compaction finishes.
    await commit(index, [replace(3, ["one more common"])]);
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.optimize;
    const during: Awaited<ReturnType<typeof answer>>[] = [];
    const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: { name?: string },
      options,
    ) {
      if (this.name === "events") during.push(await answer(reader, "common"));
      return original.call(this, options);
    });
    try {
      await index.afterCommit?.(signal);
    } finally {
      spy.mockRestore();
      events.close();
      db.close();
    }
    expect(during).toEqual([{ ids: ["s1"], partial: true }]);
    expect(said).toEqual([
      `search.lance scan skipped generation=${gen} unindexed_rows=10000 scan_rows=9999`,
    ]);
    expect(logs.info).toHaveLength(1);
    expect(logs.info[0]).toMatch(/trigger=rows scope=events .* unindexed_rows=10000 /);

    // Once it has, the search finds every session and is whole again.
    expect(await unindexedEvents(gen)).toBe(0);
    expect(await answer(reader, "common")).toEqual({ ids: ["s1", "s2", "s3"], partial: false });
  });

  it("compacts a steady trickle no more often than optimizeRows asks, and scans it meanwhile", async () => {
    const signal = new AbortController().signal;
    // optimizeRows 10 and scanRows unset: a search scans up to 9 rows.
    const { index, logs, gen } = await caughtUp({ optimizeRows: 10 });
    const reader = await open({ readOnly: true, optimizeRows: 10 });
    const seen: { unindexed: number | undefined; partial: boolean }[] = [];
    // Eight passes 15 s apart, each a page of three rows: a trickle.
    for (let n = 2; n <= 9; n++) {
      clock += 15_000;
      await commit(index, [replace(n, ["trickle common", "two", "three"])]);
      await index.maintain(signal);
      const { ids, partial } = await answer(reader, "common");
      expect(ids).toHaveLength(n);
      seen.push({ unindexed: await unindexedEvents(gen), partial });
    }
    // A compaction once the rows reach 10 (12 at the fourth pass), none before: two in eight
    // passes. Every search in between scanned the rows and found every session.
    expect(seen.map((s) => s.unindexed)).toEqual([3, 6, 9, 0, 3, 6, 9, 0]);
    expect(seen.every((s) => !s.partial)).toBe(true);
    expect(logs.info).toHaveLength(2);
    for (const line of logs.info) expect(line).toMatch(/trigger=rows .* unindexed_rows=12 /);
  });

  it("gives freed memory back after a compaction, one that throws too, and after a scrub", async () => {
    const signal = new AbortController().signal;
    const released = vi.mocked(releaseFreedMemory);
    const { index, gen } = await caughtUp({ optimizeRows: 2, scrubEvery: 0 });
    released.mockClear();
    await index.maintain(signal);
    expect(released).not.toHaveBeenCalled();

    const restore = await slowOptimize(gen, 0, [new Error("bucket unreachable")]);
    try {
      await commit(index, [replace(2, ["one", "two"])]);
      await expect(index.maintain(signal)).rejects.toThrow("bucket unreachable");
      expect(released).toHaveBeenCalledTimes(1);
      clock += 60_000;
      await index.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      expect(released).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }

    await (index as IndexStore & { requestScrub(): Promise<void> }).requestScrub();
    await index.maintain(signal);
    expect((await index.state()).requested).toBeUndefined();
    expect(released).toHaveBeenCalledTimes(3);
  });

  it("waits for the retry after an optimize of events that throws, the first one too", async () => {
    const signal = new AbortController().signal;
    const { index, logs, gen } = await caughtUp({ optimizeRows: 2 });
    const failure = () => new Error("bucket unreachable");
    const restore = await slowOptimize(gen, 0, [failure(), failure(), failure()]);
    const failed = () => logs.error.filter((l) => l.includes("search.lance compact failed"));
    try {
      await commit(index, [replace(2, ["one", "two"])]);
      await expect(index.maintain(signal)).rejects.toThrow("bucket unreachable");
      expect(failed()).toHaveLength(1);
      // Three more passes, each with a page: none tries again before the first wait, a minute.
      for (let n = 3; n <= 5; n++) {
        clock += 15_000;
        await commit(index, [replace(n, [`page ${n}`])]);
        await index.afterCommit?.(signal);
        await index.maintain(signal);
      }
      expect(failed()).toHaveLength(1);
      expect(await unindexedEvents(gen)).toBe(5);

      // The retry a minute after the failure throws too, and the next waits twice as long.
      clock += 15_000;
      await expect(index.maintain(signal)).rejects.toThrow("bucket unreachable");
      expect(failed()).toHaveLength(2);
      clock += 119_999;
      await index.maintain(signal);
      expect(failed()).toHaveLength(2);
      clock += 1;
      await expect(index.maintain(signal)).rejects.toThrow("bucket unreachable");
      expect(failed()).toHaveLength(3);

      // Once the bucket answers, the next retry indexes the rows.
      clock += 240_000;
      await index.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      expect(logs.info.at(-1)).toMatch(/trigger=rows scope=events .* unindexed_rows=5 /);
    } finally {
      restore();
    }
  });

  /** Makes every `optimize()` of `events` throw until `heal()`, and records each table's
   * `optimize()` by name, the ones that threw too. One of `sessions` takes `sessionsMs`. */
  async function failingEvents(gen: string, sessionsMs = 0) {
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.optimize;
    const tried: string[] = [];
    let failing = true;
    const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: { name?: string },
      options,
    ) {
      tried.push(this.name ?? "");
      if (this.name === "sessions") clock += sessionsMs;
      if (failing && this.name === "events") throw new Error("bucket unreachable");
      return original.call(this, options);
    });
    events.close();
    db.close();
    return {
      tried,
      heal: () => {
        failing = false;
      },
      restore: () => spy.mockRestore(),
    };
  }

  it.each([
    // The commit count is still due at the retry, which runs that compaction with events.
    { trigger: "commits", scope: "changed", retried: /trigger=commits scope=changed / },
    { trigger: "time", scope: "all", retried: /trigger=rows scope=events .* unindexed_rows=3 / },
  ])(
    "leaves events out of a $trigger compaction while its retry waits, and runs it at the retry",
    async ({ trigger, scope, retried }) => {
      const signal = new AbortController().signal;
      const { index, logs, gen } = await caughtUp({
        optimizeRows: 2,
        optimizeCommits: trigger === "commits" ? 4 : 100,
      });
      // The hourly compaction comes due a second after the failure, well within its retry wait.
      if (trigger === "time") clock += 60 * 60_000 - 1_000;
      const fails = await failingEvents(gen);
      try {
        // Between pages, an optimize of events alone throws: its retry waits a minute.
        await commit(index, [replace(2, ["one", "two"])]);
        await index.afterCommit?.(signal);
        expect(fails.tried).toEqual(["events"]);
        expect(logs.warn).toEqual([expect.stringContaining("search.lance compact deferred")]);

        // A second and two seconds later, the pass's upkeep finds the hourly or commit-count
        // compaction due. It compacts the other tables, and does not try events again.
        await commit(index, [replace(3, ["three"])]);
        clock += 1_000;
        await index.maintain(signal);
        clock += 1_000;
        await index.maintain(signal);
        expect(fails.tried.filter((t) => t === "events")).toHaveLength(1);
        expect(fails.tried.filter((t) => t !== "events").length).toBeGreaterThan(0);
        // Only the first failure, between pages.
        expect(logs.error).toEqual([
          expect.stringMatching(/^search\.lance compact failed .* trigger=rows scope=events /),
        ]);
        expect(logs.info.filter((l) => l.includes("generation="))).toEqual([
          expect.stringMatching(
            new RegExp(`trigger=${trigger} scope=${scope} .* aborted=false deferred=events$`),
          ),
        ]);
        expect(await unindexedEvents(gen)).toBe(3);

        // Once the wait is over, the retry runs the compaction events was left out of.
        fails.heal();
        clock += 60_000;
        await index.maintain(signal);
        expect(fails.tried.filter((t) => t === "events")).toHaveLength(2);
        expect(await unindexedEvents(gen)).toBe(0);
        expect(logs.info.at(-1)).toMatch(retried);
        // Its baseline caught up with it: nothing more is due.
        const before = fails.tried.length;
        clock += 1_000;
        await index.maintain(signal);
        expect(fails.tried).toHaveLength(before);
        expect(await names(index, "three")).toEqual(["s3"]);
      } finally {
        fails.restore();
      }
    },
  );

  it("indexes on the first pass after a restart the rows a failed optimize left, once a search cannot scan them", async () => {
    const signal = new AbortController().signal;
    const options = { optimizeRows: 3, scanRows: 1, optimizeCommits: 100 };
    const { index, gen } = await caughtUp(options);
    const fails = await failingEvents(gen);
    try {
      await commit(index, [replace(2, ["two"]), replace(3, ["three"]), replace(4, ["four"])]);
      await index.afterCommit?.(signal);
      expect(fails.tried).toEqual(["events"]);
      // Two rows are left: too few to start a compaction, and more than a search scans.
      await commit(index, [], [{ archive: H(4), read_at: 9, scrub: false }]);
      expect(await unindexedEvents(gen)).toBe(2);
      for (const open of opened.splice(0)) await open.close();
      fails.heal();

      // The new worker does not know of the failure, and does not wait for the hour.
      const worker = await open({ optimizeEvery: 60 * 60_000, ...options });
      clock += 1_000;
      await worker.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      expect(fails.tried).toEqual(["events", "events"]);
      // Only its first count is held to what a search scans. Later rows wait for optimizeRows.
      await commit(worker, [replace(5, ["five"]), replace(6, ["six"])]);
      await worker.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(2);
      expect(fails.tried).toHaveLength(2);
    } finally {
      fails.restore();
    }
  });

  it("retries on the first pass after a restart an optimize that made no headway", async () => {
    const signal = new AbortController().signal;
    // Three rows LanceDB leaves out of `text_idx` on every optimize, and a search scans one.
    const gen = await indexedWithUnindexed(3);
    breakTextIndex(gen, "covering");
    const options = {
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      optimizeRows: 10,
      scanRows: 1,
    };
    const first = await open(options);
    clock += 60 * 60_000;
    // The hourly compaction leaves every table at its baseline, and the rows outside the index.
    await first.maintain(signal);
    for (const open of opened.splice(0)) await open.close();
    const worker = await open(options);
    const spy = await optimizes(gen);
    try {
      await worker.maintain(signal);
      expect(spy.all().filter((name) => name !== "meta")).toEqual(["events"]);
      // It made no headway either, so the next one waits a minute.
      await worker.maintain(signal);
      expect(spy.events()).toBe(1);
      clock += 60_000;
      await worker.maintain(signal);
      expect(spy.events()).toBe(2);
    } finally {
      spy.restore();
    }
  });

  it.each(["between pages", "at a pass's end"])(
    "runs a due retry %s though the reads of the index keep failing",
    async (when) => {
      const signal = new AbortController().signal;
      const { index, gen } = await caughtUp({ optimizeRows: 2 });
      const fails = await failingEvents(gen);
      const run = async () =>
        when === "between pages" ? index.afterCommit?.(signal) : index.maintain(signal);
      try {
        await commit(index, [replace(2, ["one", "two"])]);
        await index.afterCommit?.(signal);
        expect(fails.tried).toEqual(["events"]);
        fails.heal();
        const failStats = await statsHook(gen, async () => {
          throw new Error("stats unavailable");
        });
        try {
          clock += 59_999;
          await run();
          expect(fails.tried).toEqual(["events"]);
          clock += 1;
          await run();
          expect(fails.tried).toEqual(["events", "events"]);
          // It went through, so nothing waits on another, however long the reads fail.
          for (let i = 0; i < 20; i++) {
            clock += 60_000;
            await run();
          }
          expect(fails.tried).toEqual(["events", "events"]);
        } finally {
          failStats();
        }
        expect(await unindexedEvents(gen)).toBe(0);
      } finally {
        fails.restore();
      }
    },
  );

  it("keeps a retry's deadline when another table's compaction takes long meanwhile", async () => {
    const signal = new AbortController().signal;
    const { index, logs, gen } = await caughtUp({ optimizeRows: 2, optimizeCommits: 4 });
    const fails = await failingEvents(gen, 40_000);
    try {
      await commit(index, [replace(2, ["one", "two"])]);
      await index.afterCommit?.(signal);
      const failedAt = clock;
      await commit(index, [replace(3, ["three"])]);
      clock += 1_000;
      await index.maintain(signal);
      expect(logs.info.at(-1)).toMatch(/trigger=commits .* deferred=events$/);
      expect(clock - failedAt).toBe(41_000);
      fails.heal();
      clock = failedAt + 59_999;
      await index.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(3);
      clock += 1;
      await index.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(0);
    } finally {
      fails.restore();
    }
  });

  it.each(["commits", "time"])(
    "waits for the retry after events throws in a compaction by %s, and compacts the other tables meanwhile",
    async (trigger) => {
      const signal = new AbortController().signal;
      const { index, logs, gen } = await caughtUp({
        optimizeCommits: trigger === "commits" ? 4 : 100,
      });
      if (trigger === "time") clock += 60 * 60_000;
      const fails = await failingEvents(gen);
      const tried = () => fails.tried.filter((name) => name === "events").length;
      try {
        await commit(index, [replace(2, ["two"])]);
        await commit(index, [replace(3, ["three"])]);
        await expect(index.maintain(signal)).rejects.toThrow("bucket unreachable");
        expect(fails.tried).toEqual(["events"]);
        // A light stream: a page every 15 s. The next pass compacts the other tables.
        for (let n = 4; n <= 6; n++) {
          clock += 15_000;
          await commit(index, [replace(n, [`page ${n}`])]);
          await index.maintain(signal);
        }
        expect(tried()).toBe(1);
        expect(fails.tried).toContain("sessions");
        expect(logs.info).toContainEqual(
          expect.stringMatching(new RegExp(`trigger=${trigger} .* deferred=events$`)),
        );
        // The retry a minute after the failure throws too, and the next waits two minutes.
        clock += 15_000;
        await expect(index.maintain(signal)).rejects.toThrow("bucket unreachable");
        expect(tried()).toBe(2);
        fails.heal();
        clock += 119_999;
        await index.maintain(signal);
        expect(tried()).toBe(2);
        clock += 1;
        await index.maintain(signal);
        expect(tried()).toBe(3);
        expect(await unindexedEvents(gen)).toBe(0);
      } finally {
        fails.restore();
      }
    },
  );

  it("stops reading the index for a failed optimize once its retry finds the rows few enough to scan", async () => {
    const signal = new AbortController().signal;
    const { index, gen } = await caughtUp({ optimizeRows: 2 });
    const fails = await failingEvents(gen);
    const reads: string[] = [];
    const restoreStats = await statsHook(gen, async (name, read) => {
      reads.push(name);
      return read();
    });
    try {
      await commit(index, [replace(2, ["two"]), replace(3, ["three"])]);
      await index.afterCommit?.(signal);
      expect(fails.tried).toEqual(["events"]);
      // One of the two rows goes: one is left, which a search scans (scanRows 1 by default).
      await commit(index, [], [{ archive: H(3), read_at: 9, scrub: false }]);
      await index.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(1);
      fails.heal();

      // The retry comes due, finds one row, and needs no optimize: it ends the wait.
      clock += 60_000;
      await index.maintain(signal);
      expect(fails.tried).toEqual(["events"]);
      // Idle passes after it read no index stats.
      reads.length = 0;
      for (let i = 0; i < 3; i++) {
        clock += 15_000;
        await index.maintain(signal);
      }
      expect(reads).toEqual([]);
      expect(fails.tried).toEqual(["events"]);
      expect(await names(index, "two")).toEqual(["s2"]);
    } finally {
      restoreStats();
      fails.restore();
    }
  });

  it("scans a prefix index's tail that no compaction is coming for while text_idx is caught up", async () => {
    const signal = new AbortController().signal;
    // LanceDB skips `text_prefix_idx` on every optimize, and brings `text_idx` up to date.
    const gen = await indexedWithUnindexed(2);
    breakTextIndex(gen, "covering", "text_prefix_idx");
    const { worker } = await reopened();
    await worker.compact?.(signal);
    expect(await unindexedEvents(gen)).toBe(0);
    const warned: string[] = [];
    // optimizeRows 2 and scanRows unset: a search scans a tail of one row.
    const reader = await open({
      readOnly: true,
      optimizeRows: 2,
      log: { info: () => {}, warn: (l) => warned.push(l), error: () => {} },
    });
    expect(await answer(reader, "row")).toEqual({ ids: ["s2", "s3"], partial: false });
    // `ro*` reads the prefix index, two rows behind. No compaction will index them, since the
    // worker counts `text_idx`: the search scans them, as with the old 20,000-row bound.
    expect(await answer(reader, "ro*")).toEqual({ ids: ["s2", "s3"], partial: false });
    expect(warned).toEqual([
      `search.lance scan kept generation=${gen} reason=index_lagging unindexed_rows=2 scan_rows=1`,
    ]);
    // A scanRows that is set applies as written.
    const strict = await open({ readOnly: true, optimizeRows: 2, scanRows: 1 });
    expect(await answer(strict, "ro*")).toEqual({ ids: [], partial: true });
  });

  it("does not scan a prefix index's tail when the count of text_idx cannot be read", async () => {
    // Both indexes two rows behind: under heavy ingest a compaction is coming for them.
    const gen = await indexedWithUnindexed(2);
    const warned: string[] = [];
    const reader = await open({
      readOnly: true,
      optimizeRows: 2,
      log: { info: () => {}, warn: (l) => warned.push(l), error: () => {} },
    });
    const restore = await statsHook(gen, async (name, read) => {
      if (name === "text_idx") throw new Error("bucket unreachable");
      return read();
    });
    try {
      // The prefix index's own count reads: two rows, past the one a search scans. The count of
      // text_idx that would show no compaction is coming fails, so nothing is ruled out.
      expect(await answer(reader, "ro*")).toEqual({ ids: [], partial: true });
      expect(warned).toEqual([
        `search.lance scan stats_failed generation=${gen} error=bucket unreachable`,
      ]);
    } finally {
      restore();
    }
  });

  it("warns of no lagging index when every row is indexed, at optimizeRows 1", async () => {
    await caughtUp();
    const warned: string[] = [];
    const reader = await open({
      readOnly: true,
      optimizeRows: 1,
      log: { info: () => {}, warn: (l) => warned.push(l), error: () => {} },
    });
    expect(await answer(reader, "seed")).toEqual({ ids: ["s1"], partial: false });
    expect(warned).toEqual([]);
  });

  it("compares a scanRows that is set with the tail itself, at optimizeRows too", async () => {
    const signal = new AbortController().signal;
    const { index, gen } = await caughtUp({ optimizeRows: 1_000 });
    // 13 rows, as one 13,000-row page is to a scan_rows of 10,000.
    await commit(index, [
      replace(
        2,
        Array.from({ length: 13 }, (_, i) => `page common ${i}`),
      ),
    ]);
    await index.maintain(signal);
    expect(await unindexedEvents(gen)).toBe(13);
    // scanRows and optimizeRows both 10: the tail is past scanRows, so the index alone answers.
    const capped = await open({ readOnly: true, optimizeRows: 10, scanRows: 10 });
    expect(await answer(capped, "common")).toEqual({ ids: ["s1"], partial: true });
    // Unset, with optimizeRows 50, it scans up to 49 rows: past a fixed bound of 12.
    const unset = await open({ readOnly: true, optimizeRows: 50 });
    expect(await answer(unset, "common")).toEqual({ ids: ["s1", "s2"], partial: false });
    const fixed = await open({ readOnly: true, optimizeRows: 50, scanRows: 12 });
    expect(await answer(fixed, "common")).toEqual({ ids: ["s1"], partial: true });
  });

  it("scans up to scanRows unindexed rows in a search, and reads the index alone past that", async () => {
    const signal = new AbortController().signal;
    const { index, gen } = await caughtUp({ optimizeRows: 1_000 });
    const said: string[] = [];
    const reader = await open({
      readOnly: true,
      scanRows: 3,
      log: { info: (l) => said.push(l), warn: () => {}, error: () => {} },
    });
    const found = async (from: IndexStore, q: string, extra: Partial<BackendQuery> = {}) =>
      (await names(from, q, extra)).sort();

    // Two rows committed and not indexed yet: a search scans them, and finds the session.
    await commit(index, [replace(2, ["fresh common", "more"])]);
    expect(await found(reader, "common")).toEqual(["s1", "s2"]);
    expect(said).toEqual([]);

    // Five rows is past scanRows, so the search answers from the index, without the two
    // sessions committed since the worker last compacted.
    await commit(index, [replace(3, ["newest common", "and", "more"])]);
    expect(await found(reader, "common")).toEqual(["s1"]);
    expect(await found(reader, "newest")).toEqual([]);
    expect(await found(reader, "common", { sort: "recent" })).toEqual(["s1"]);
    expect(said).toEqual([
      `search.lance scan skipped generation=${gen} unindexed_rows=5 scan_rows=3`,
    ]);
    // It says so at most once a minute.
    clock += 60_000;
    await found(reader, "common");
    expect(said).toHaveLength(2);
    // An index opened with more scanRows (999, one fewer than its optimizeRows) still scans them.
    expect(await found(index, "common")).toEqual(["s1", "s2", "s3"]);

    // A session removed since leaves the results at its commit, read from the index or not.
    await commit(index, [], [{ archive: H(1), read_at: 2, scrub: false }]);
    const gone = await reader.query({
      match: tree("common"),
      viewer: LOCAL_VIEWER,
      sort: "relevance",
      limit: 20,
      offset: 0,
      matches: 1,
    });
    expect(gone).toEqual({ total: 0, hits: [], partial: true });

    // Once the worker has compacted, the search finds the sessions it left out.
    clock += 60 * 60_000;
    await index.maintain(signal);
    expect(await found(reader, "common")).toEqual(["s2", "s3"]);

    // With scanRows 0 a search never scans, and finds a session only once it is indexed.
    const never = await open({ readOnly: true, scanRows: 0 });
    await commit(index, [replace(4, ["late common"])]);
    expect(await found(never, "common")).toEqual(["s2", "s3"]);
    expect(await found(reader, "common")).toEqual(["s2", "s3", "s4"]);
  });

  /** Runs `hook` in place of every `indexStats()` of a table, with the real read to call. */
  async function statsHook(
    gen: string,
    hook: (name: string, read: () => Promise<unknown>) => Promise<unknown>,
  ) {
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.indexStats;
    const spy = vi.spyOn(proto, "indexStats").mockImplementation(function (
      this: unknown,
      name: unknown,
    ) {
      return hook(String(name), () => original.call(this, name));
    });
    events.close();
    db.close();
    return () => spy.mockRestore();
  }

  /** Commits `updates` as `owner`'s page. */
  async function commitAs(index: IndexStore, owner: string, updates: SessionUpdate[]) {
    return index.commit({
      generation: await index.generation(),
      owner,
      updates,
      removals: [],
      feed: [],
      seen: [],
      cursor: undefined,
      forgetBefore: 0,
    });
  }

  const sorted = async (from: IndexStore, q: string, extra: Partial<BackendQuery> = {}) =>
    (await names(from, q, extra)).sort();

  it("says an answer read from the index alone is partial, and one that scanned is not", async () => {
    const { index } = await caughtUp({ optimizeRows: 1_000 });
    const reader = await open({ readOnly: true, scanRows: 1 });
    const answer = (from: IndexStore) =>
      from.query({
        match: tree("common"),
        viewer: LOCAL_VIEWER,
        sort: "recent",
        limit: 20,
        offset: 0,
        matches: 0,
      });
    await commit(index, [replace(2, ["common fresh"])]);
    // One unindexed row is scanned: the answer is whole.
    expect(await answer(reader)).toMatchObject({ total: 2 });
    expect((await answer(reader)).partial).toBeUndefined();
    // A session with no match in it takes the count past scanRows, and the same search now
    // leaves s2 out. It says so, since nothing else tells the two answers apart.
    await commit(index, [replace(3, ["unrelated"])]);
    expect(await answer(reader)).toMatchObject({ total: 1, partial: true });
    expect((await answer(index)).partial).toBeUndefined();
    // With scanRows 0 an answer is partial only when rows were left out.
    const never = await open({ readOnly: true, scanRows: 0 });
    expect(await answer(never)).toMatchObject({ total: 1, partial: true });
    clock += 60 * 60_000;
    await index.maintain(new AbortController().signal);
    expect(await answer(never)).toMatchObject({ total: 2 });
    expect((await answer(never)).partial).toBeUndefined();
  });

  it("decides every page alone, whatever its offset, and says partial for that page", async () => {
    const { index, gen } = await caughtUp({ optimizeRows: 1_000 });
    const said: string[] = [];
    const reader = await open({
      readOnly: true,
      scanRows: 1,
      log: { info: (l) => said.push(l), warn: () => {}, error: () => {} },
    });
    /** The page at `offset` of the matches, newest first, one session to a page. */
    const page = async (offset: number) => {
      const found = await reader.query({
        match: tree("common"),
        viewer: LOCAL_VIEWER,
        sort: "recent",
        limit: 1,
        offset,
        matches: 0,
      });
      return {
        ids: found.hits.map((h) => h.session.session_id),
        total: found.total,
        partial: found.partial,
      };
    };
    // One unindexed row: every page scans it, and none is partial.
    await commit(index, [replace(2, ["common fresh"], { updated_at: "2026-11-14T10:00:00.000Z" })]);
    expect(await page(0)).toEqual({ ids: ["s2"], total: 2 });
    expect(await page(1)).toEqual({ ids: ["s1"], total: 2 });
    expect(said).toEqual([]);

    // Two rows are past scanRows. A later page reads the index alone as a first page does: an
    // offset asks for no scan. Each says partial for itself, and the offset now counts into
    // the sessions the index alone holds, where s1 is first.
    await commit(index, [replace(3, ["unrelated"])]);
    expect(await page(0)).toEqual({ ids: ["s1"], total: 1, partial: true });
    expect(await page(1)).toEqual({ ids: [], total: 1, partial: true });
    expect(said).toEqual([
      `search.lance scan skipped generation=${gen} unindexed_rows=2 scan_rows=1`,
    ]);

    // Once every row is indexed, the same offsets are pages of the whole answer again.
    clock += 60 * 60_000;
    await index.maintain(new AbortController().signal);
    expect(await page(0)).toEqual({ ids: ["s2"], total: 2 });
    expect(await page(1)).toEqual({ ids: ["s1"], total: 2 });
  });

  it("scans for a later page too while a scalar index is behind, so it hides no indexed session", async () => {
    // A first build: the scalar indexes hold the rows up to its last optimize, and the
    // full-text index holds every row.
    const worker = await open({ buildOptimizeRows: 3, optimizeRows: 1_000 });
    const gen = await worker.generation();
    await commitAs(worker, "alice", [
      replace(1, ["common first"], { updated_at: "2026-11-14T10:00:00.000Z" }),
      replace(9, ["seed unrelated"]),
    ]);
    await commitAs(worker, "bob", [replace(2, ["common from the last page"], { owner: "bob" })]);
    await pass(worker);
    const warned: string[] = [];
    // scanRows 0 reads the index alone whenever the counts allow it.
    const reader = await open({
      readOnly: true,
      scanRows: 0,
      log: { info: () => {}, warn: (l) => warned.push(l), error: () => {} },
    });
    const alice = { ...LOCAL_VIEWER, everything: false, own: ["alice"] };
    const page = async (offset: number) => {
      const found = await reader.query({
        match: tree("common"),
        viewer: alice,
        sort: "recent",
        limit: 1,
        offset,
        matches: 0,
      });
      return {
        ids: found.hits.map((h) => h.session.session_id),
        total: found.total,
        partial: found.partial,
      };
    };
    // s2 is in the full-text index and outside `owner_idx` and `visibility_idx`, which alice's
    // filter reads. Read from the index alone, the second page would be empty.
    expect(await page(0)).toEqual({ ids: ["s1"], total: 2 });
    expect(await page(1)).toEqual({ ids: ["s2"], total: 2 });
    expect(warned).toEqual([
      `search.lance scan kept generation=${gen} reason=index_behind unindexed_rows=0 scan_rows=0`,
    ]);
  });

  it("scans, whatever scanRows says, while a scalar index is behind the full-text index", async () => {
    const signal = new AbortController().signal;
    // A first build: its scalar indexes hold the rows up to the build's last optimize, and the
    // full-text index, built when it catches up, holds every row.
    const worker = await open({ buildOptimizeRows: 3, optimizeRows: 1_000 });
    const gen = await worker.generation();
    await commitAs(worker, "alice", [replace(1, ["common first"]), replace(9, ["seed unrelated"])]);
    await commitAs(worker, "bob", [replace(2, ["common from the last page"], { owner: "bob" })]);
    await pass(worker);
    const second = await open();
    const tail = (n: number) => [
      replace(n, ["common tail"], { owner: "bob" }),
      replace(n + 1, ["unrelated"], { owner: "bob" }),
    ];
    await commitAs(second, "bob", tail(3));
    const warned: string[] = [];
    const reader = await open({
      readOnly: true,
      scanRows: 1,
      log: { info: () => {}, warn: (l) => warned.push(l), error: () => {} },
    });
    // Alice may read her own sessions and the org's. fastSearch() would skip the fragment of
    // s2, which is public and in the full-text index, because `visibility_idx` and `owner_idx`
    // do not hold it yet.
    const alice = { ...LOCAL_VIEWER, everything: false, own: ["alice"] };
    expect(await sorted(reader, "common", { viewer: alice })).toEqual(["s1", "s2", "s3"]);
    expect(await sorted(reader, "com*", { viewer: alice })).toEqual(["s1", "s2", "s3"]);
    expect(warned).toEqual([
      `search.lance scan kept generation=${gen} reason=index_behind unindexed_rows=2 scan_rows=1`,
    ]);
    const never = await open({ readOnly: true, scanRows: 0 });
    expect(await sorted(never, "common", { viewer: alice })).toEqual(["s1", "s2", "s3"]);
    expect(warned).toHaveLength(1);

    // A search with no filter has nothing for a scalar index to prefilter: it reads the
    // full-text index alone, finds s2 there, and says it left the tail out.
    const all = await reader.query({
      match: tree("common"),
      viewer: LOCAL_VIEWER,
      sort: "relevance",
      limit: 20,
      offset: 0,
      matches: 0,
    });
    expect(all.hits.map((h) => h.session.session_id).sort()).toEqual(["s1", "s2"]);
    expect(all.partial).toBe(true);
    expect(warned).toHaveLength(1);
    // By `recent` it filters by `session_updated` at its cap, so it scans as a filter does.
    expect(await sorted(reader, "common", { sort: "recent" })).toEqual(["s1", "s2", "s3"]);

    // The pass's upkeep brings every index to the same rows. Past scanRows again, the search
    // reads the index alone, and still finds s2.
    await worker.maintain(signal);
    await commitAs(second, "bob", tail(5));
    expect(await sorted(reader, "common", { viewer: alice })).toEqual(["s1", "s2", "s3"]);
    expect(await sorted(reader, "com*", { viewer: alice })).toEqual(["s1", "s2", "s3"]);
    expect(await sorted(never, "common", { viewer: alice })).toEqual(["s1", "s2", "s3"]);
    expect(warned).toHaveLength(1);
  });

  it("scans when the count of unindexed rows cannot be read, and says so once a minute", async () => {
    const { index, gen } = await caughtUp({ optimizeRows: 1_000 });
    await commit(index, [replace(2, ["fresh common", "more"])]);
    const warned: string[] = [];
    const reader = await open({
      readOnly: true,
      scanRows: 1,
      log: { info: () => {}, warn: (l) => warned.push(l), error: () => {} },
    });
    let failing = true;
    const restore = await statsHook(gen, async (name, read) => {
      if (failing && name === "text_idx") throw new Error("bucket unreachable");
      return read();
    });
    try {
      // The read of the count fails, the search does not: it scans the two rows.
      expect(await sorted(reader, "common")).toEqual(["s1", "s2"]);
      expect(await sorted(reader, "common")).toEqual(["s1", "s2"]);
      expect(warned).toEqual([
        `search.lance scan stats_failed generation=${gen} error=bucket unreachable`,
      ]);
      clock += 60_000;
      expect(await sorted(reader, "common")).toEqual(["s1", "s2"]);
      expect(warned).toHaveLength(2);
      // A failed read is not kept. The next one counts two rows, past scanRows.
      failing = false;
      expect(await sorted(reader, "common")).toEqual(["s1"]);
    } finally {
      restore();
    }
  });

  it("reads the count and runs the query on one version of events", async () => {
    const { index, gen } = await caughtUp({ optimizeRows: 1_000 });
    const never = await open({ readOnly: true, scanRows: 0 });
    const scanning = await open({ readOnly: true });
    let next = 2;
    // The worker commits a session between each search's count and its query.
    const restore = await statsHook(gen, async (name, read) => {
      const stats = await read();
      if (name === "text_idx") await commit(index, [replace(next++, ["common raced"])]);
      return stats;
    });
    try {
      // scanRows 0 never scans: s2 is committed under the search, and not in its answer.
      expect(await sorted(never, "common")).toEqual(["s1"]);
      // A search that scans reads the version it counted, which holds s2 and not s3.
      expect(await sorted(scanning, "common")).toEqual(["s1", "s2"]);
      expect(await sorted(scanning, "common", { sort: "recent" })).toEqual(["s1", "s2", "s3"]);
    } finally {
      restore();
    }
    expect(await sorted(scanning, "common")).toEqual(["s1", "s2", "s3", "s4"]);
    expect(await sorted(never, "common")).toEqual(["s1"]);
  });

  /** Each match of `q` as `session: event_index text`, one page at a time. */
  const matched = async (from: IndexStore, q: string, extra: Partial<BackendQuery> = {}) =>
    (
      await from.query({
        match: tree(q),
        viewer: LOCAL_VIEWER,
        sort: "relevance",
        limit: 20,
        offset: 0,
        matches: 1,
        ...extra,
      })
    ).hits.flatMap((h) =>
      h.matches.map(
        (m) =>
          `${h.session.session_id}: ${m.event_index} ${m.marked.replaceAll(/[^a-z0-9 ]/g, "")}`,
      ),
    );

  it("breaks a tie between equal scores by row, the order one commit wrote them in", async () => {
    const index = await open();
    // Twelve records of the same text score the same. By the record's id, "…/10/user" came
    // before "…/2/user"; by row, the session's records come in the order they were written.
    await commit(index, [
      replace(
        1,
        Array.from({ length: 12 }, () => "tied words"),
      ),
    ]);
    await pass(index);
    const tied = Array.from({ length: 12 }, (_, i) => `s1: ${i} tied words`);
    for (const matches of [1, 2, 3, 5, 12]) {
      expect(await matched(index, "tied", { matches })).toEqual(tied.slice(0, matches));
    }
    // A better-scored record still comes first, and the tie after it by row.
    await commit(index, [replace(2, ["tied", "tied words", "tied words"])]);
    await pass(index);
    const s2 = (await matched(index, "tied", { matches: 3 })).filter((m) => m.startsWith("s2"));
    expect(s2).toEqual(["s2: 0 tied", "s2: 1 tied words", "s2: 2 tied words"]);
  });

  it("fetches the rows it picked, from the index and from the rows it scans", async () => {
    const { index } = await caughtUp({ optimizeRows: 1_000 });
    const scanning = await open({ readOnly: true });
    const never = await open({ readOnly: true, scanRows: 0 });
    // s2's records are outside the full-text index: the scanning search reads them from the
    // tail, and fetches them by the row ids the scan gave.
    await commit(index, [replace(2, ["filler", "fresh common", "common common again"])]);
    expect((await matched(scanning, "common", { matches: 2 })).sort()).toEqual([
      "s1: 0 seed common",
      "s2: 1 fresh common",
      "s2: 2 common common again",
    ]);
    expect(await matched(never, "common", { matches: 2 })).toEqual(["s1: 0 seed common"]);
    // Replaced since: the search fetches the new records, not the old rows at their place.
    await commit(index, [replace(1, ["reseeded common"])]);
    expect((await matched(scanning, "common", { matches: 2 })).sort()).toEqual([
      "s1: 0 reseeded common",
      "s2: 1 fresh common",
      "s2: 2 common common again",
    ]);
  });

  it("fetches a page's records from the version it searched, though compaction moved them since", async () => {
    const { index, gen } = await caughtUp({ optimizeRows: 1_000 });
    await commit(index, [replace(2, ["second common"]), replace(3, ["third common"])]);
    const reader = await open({ readOnly: true });
    // Between the search and its fetch, the worker replaces s1 and compacts, so every row
    // moves: the fetch still reads the rows the search found.
    const db = await connect(join(uri, gen));
    const handle = await db.openTable("events");
    const proto = Object.getPrototypeOf(handle);
    handle.close();
    const original = proto.takeRowIds;
    let raced = false;
    const spy = vi.spyOn(proto, "takeRowIds").mockImplementation(function (
      this: unknown,
      ids: unknown,
    ) {
      const take = original.call(this, ids);
      const read = take.toArray.bind(take);
      take.toArray = async (...args: unknown[]) => {
        if (!raced) {
          raced = true;
          await commit(index, [replace(1, ["moved common", "and more"])]);
          const events = await db.openTable("events");
          await events.optimize({ cleanupOlderThan: new Date(0) });
          events.close();
        }
        return read(...args);
      };
      return take;
    });
    try {
      expect((await matched(reader, "common")).sort()).toEqual([
        "s1: 0 seed common",
        "s2: 0 second common",
        "s3: 0 third common",
      ]);
      expect(raced).toBe(true);
    } finally {
      spy.mockRestore();
      db.close();
    }
    expect((await matched(reader, "common")).sort()).toEqual([
      "s1: 0 moved common",
      "s2: 0 second common",
      "s3: 0 third common",
    ]);
  });

  it("pages with offsets, each page's records its own, while commits and compaction move rows between pages", async () => {
    const { index } = await caughtUp({ optimizeRows: 1_000 });
    await commit(
      index,
      [2, 3, 4].map((n) =>
        replace(n, [`page${n} common`], { updated_at: `2026-11-14T1${n - 2}:00:00.000Z` }),
      ),
    );
    // Newest first: s4 at 12:00, s3, s2, then s1 at 09:00.
    const page = (offset: number) => matched(index, "common", { sort: "recent", limit: 1, offset });
    expect(await page(0)).toEqual(["s4: 0 page4 common"]);
    // A commit and a compaction between pages: rows move, and the next page still fetches
    // the records of its own session.
    await commit(index, [replace(1, ["filler", "seed common"])]);
    clock += 60 * 60_000;
    await index.maintain(new AbortController().signal);
    expect(await page(1)).toEqual(["s3: 0 page3 common"]);
    expect(await page(2)).toEqual(["s2: 0 page2 common"]);
    expect(await page(3)).toEqual(["s1: 1 seed common"]);
    expect(await page(4)).toEqual([]);
  });

  it("runs only the rows trigger between pages, and leaves the hour and the commits to the pass's upkeep", async () => {
    const signal = new AbortController().signal;
    const { index, logs, gen } = await caughtUp({ optimizeRows: 2, optimizeCommits: 1 });
    const spy = await optimizes(gen);
    const root = await connect(uri);
    const optimizedAt = async () => {
      const meta = await root.openTable("meta");
      try {
        const rows = await meta.query().where(`key = '${gen}.optimized_at'`).toArray();
        return rows[0]?.value as string | undefined;
      } finally {
        meta.close();
      }
    };
    try {
      const before = await optimizedAt();
      // The hourly compaction and the one by optimizeCommits are both due, with two rows.
      clock += 60 * 60_000;
      await commit(index, [replace(2, ["one", "two"])]);
      await index.afterCommit?.(signal);
      expect(logs.info).toHaveLength(1);
      expect(logs.info[0]).toMatch(
        /trigger=rows scope=events versions_advanced=\d+ unindexed_rows=2 /,
      );
      expect(spy.all()).toEqual(["events"]);
      expect(await optimizedAt()).toBe(before);
      // The pass's own upkeep then runs the hourly one, and optimizes `meta`.
      await index.maintain(signal);
      expect(logs.info).toHaveLength(3);
      expect(logs.info[1]).toMatch(/trigger=time scope=all /);
      expect(logs.info[2]).toMatch(/^search\.lance compact table=meta /);
      expect(await optimizedAt()).not.toBe(before);
      expect(logs.warn).toEqual([]);
    } finally {
      spy.restore();
      root.close();
    }
  });

  it("starts no compaction between pages once the pass is told to stop", async () => {
    const { index, logs, gen } = await caughtUp({ optimizeRows: 2 });
    const spy = await optimizes(gen);
    try {
      await commit(index, [replace(2, ["one", "two"])]);
      const stopped = new AbortController();
      stopped.abort();
      await index.afterCommit?.(stopped.signal);
      expect(spy.all()).toEqual([]);
      expect(logs.info).toEqual([]);
      expect(logs.warn).toEqual([]);
      expect(await unindexedEvents(gen)).toBe(2);

      // Told to stop while it reads the count: it starts none either.
      const stopping = new AbortController();
      const restore = await statsHook(gen, async (_name, read) => {
        stopping.abort();
        return read();
      });
      try {
        await index.afterCommit?.(stopping.signal);
      } finally {
        restore();
      }
      expect(spy.all()).toEqual([]);
      expect(logs.warn).toEqual([]);
      await index.afterCommit?.(new AbortController().signal);
      expect(await unindexedEvents(gen)).toBe(0);
    } finally {
      spy.restore();
    }
  });

  it("starts no optimize when told to stop while the optimize's own handle reads the index", async () => {
    const { index, logs, gen } = await caughtUp({ optimizeRows: 3 });
    const spy = await optimizes(gen);
    await commit(index, [replace(2, ["one", "two", "three"])]);
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.indexStats;
    events.close();
    db.close();
    const stopping = new AbortController();
    // The worker counts the unindexed rows on the handle it keeps. `optimize()` opens one of
    // its own, and reads the version and the index on it before it optimizes: the pass is told
    // to stop during that read, the last thing before `Table.optimize()`.
    let counting: unknown;
    const stats = vi.spyOn(proto, "indexStats").mockImplementation(async function (
      this: unknown,
      name: unknown,
    ) {
      const read = await original.call(this, name);
      if (name === "text_idx") {
        counting ??= this;
        if (this !== counting) stopping.abort();
      }
      return read;
    });
    try {
      try {
        await index.afterCommit?.(stopping.signal);
        expect(stopping.signal.aborted).toBe(true);
      } finally {
        stats.mockRestore();
      }
      // LanceDB cannot cancel an optimize, so none was started.
      expect(spy.all()).toEqual([]);
      expect(await unindexedEvents(gen)).toBe(3);
      expect(logs.warn).toHaveLength(1);
      expect(logs.warn[0]).toMatch(/trigger=rows scope=events .* aborted=true$/);
      expect(logs.error).toEqual([]);
      // The next pass compacts them.
      await index.afterCommit?.(new AbortController().signal);
      expect(spy.all()).toEqual(["events"]);
      expect(await unindexedEvents(gen)).toBe(0);
    } finally {
      spy.restore();
    }
  });

  it("counts commits against a legacy positional optimized_versions baseline after an upgrade", async () => {
    const signal = new AbortController().signal;
    const index = await open({ optimizeEvery: 60 * 60_000, optimizeCommits: 5 });
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(signal);
    const gen = await index.generation();

    // Rewrite optimized_versions to 0.36.1's unnamed positional CSV format.
    const db = await connect(join(uri, gen));
    const positional = (
      await Promise.all(
        ["events", "sessions", "llm_calls", "cursors", "seen", "changes"].map(async (k) => {
          const t = await db.openTable(k);
          try {
            return String(await t.version());
          } finally {
            t.close();
          }
        }),
      )
    ).join(",");
    db.close();
    const root = await connect(uri);
    const meta = await root.openTable("meta");
    await meta
      .mergeInsert("key")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute(
        makeArrowTable([{ key: `${gen}.optimized_versions`, value: positional }], {
          schema: new Schema([
            new Field("key", new Utf8(), false),
            new Field("value", new Utf8(), false),
          ]),
        }),
      );
    meta.close();
    root.close();

    // Restarted worker reads the legacy positional baseline and still triggers at 6 >= 5 versions.
    const restarted = await open({ optimizeEvery: 60 * 60_000, optimizeCommits: 5 });
    await commit(restarted, [replace(2, ["two"])]);
    await commit(restarted, [replace(3, ["three"])]);
    await commit(restarted, [replace(4, ["four"])]);
    await restarted.maintain(signal);
    expect(await unindexedEvents(gen)).toBe(0);
  });

  it("optimizes events alone when unindexed full-text rows reach optimizeRows, without resetting optimizeEvery", async () => {
    const signal = new AbortController().signal;
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const index = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      optimizeRows: 5,
      log: {
        info: (l) => logs.info.push(l),
        warn: (l) => logs.warn.push(l),
        error: (l) => logs.error.push(l),
      },
    });
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(signal);
    const gen = await index.generation();
    expect(logs.info).toHaveLength(2);
    expect(logs.info[0]).toMatch(
      new RegExp(
        `^search\\.lance compact generation=${gen} trigger=time scope=all versions_advanced=\\d+ duration_ms=\\d+ aborted=false$`,
      ),
    );
    expect(logs.info[1]).toMatch(/^search\.lance compact table=meta duration_ms=\d+$/);
    logs.info.length = 0;

    // One single commit with 6 event rows (only +2 events versions << 100, well before 1h)
    // crosses optimizeRows (5) -> optimizes events alone and keeps optimized_at intact.
    const root = await connect(uri);
    const readMeta = async (key: string) => {
      const m = await root.openTable("meta");
      try {
        const rows = await m.query().where(`key = '${key}'`).toArray();
        return rows[0]?.value as string | undefined;
      } finally {
        m.close();
      }
    };
    const initialOptAt = await readMeta(`${gen}.optimized_at`);

    clock += 15_000;
    await commit(index, [replace(2, ["one", "two", "three", "four", "five", "six"])]);
    await index.maintain(signal);
    expect(await unindexedEvents(gen)).toBe(0);
    expect(await names(index, "six")).toEqual(["s2"]);
    expect(await readMeta(`${gen}.optimized_at`)).toBe(initialOptAt);
    expect(logs.info).toHaveLength(1);
    expect(logs.info[0]).toMatch(
      new RegExp(
        `^search\\.lance compact generation=${gen} trigger=rows scope=events versions_advanced=2 unindexed_rows=6 duration_ms=\\d+ aborted=false$`,
      ),
    );
    logs.info.length = 0;

    // Idle pass does not re-optimize; once optimizeEvery elapses, full compaction runs for the
    // remaining uncompacted tables (sessions, seen, cursors) and advances optimized_at.
    await index.maintain(signal);
    expect(logs.info).toEqual([]);

    clock += 60 * 60_000;
    await index.maintain(signal);
    expect(await readMeta(`${gen}.optimized_at`)).not.toBe(initialOptAt);
    expect(logs.info).toHaveLength(2);
    expect(logs.info[0]).toContain("trigger=time scope=all");
    expect(logs.info[1]).toMatch(/^search\.lance compact table=meta duration_ms=\d+$/);
    root.close();
  });

  it("logs every compaction (time, commits, aborted, skipped, failed) and rate-limits scrub skips", async () => {
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const log = {
      info: (l: string) => logs.info.push(l),
      warn: (l: string) => logs.warn.push(l),
      error: (l: string) => logs.error.push(l),
    };
    const signal = new AbortController().signal;
    const index = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 4,
      optimizeRows: 10_000,
      log,
    });
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(signal);
    const gen = await index.generation();
    expect(logs.info[0]).toMatch(
      new RegExp(`generation=${gen} trigger=time scope=all .* aborted=false$`),
    );
    expect(logs.info[1]).toMatch(/^search\.lance compact table=meta duration_ms=\d+$/);

    // Trigger commits compaction (2 commits = 4 versions >= 4).
    await commit(index, [replace(2, ["two"])]);
    await commit(index, [replace(3, ["three"])]);
    await index.maintain(signal);
    expect(logs.info.at(-1)).toMatch(
      new RegExp(
        `generation=${gen} trigger=commits scope=changed versions_advanced=4 duration_ms=\\d+ aborted=false$`,
      ),
    );

    // Aborted compaction logs a warning with aborted=true.
    await commit(index, [replace(4, ["four"])]);
    await commit(index, [replace(5, ["five"])]);
    const aborted = new AbortController();
    aborted.abort();
    await index.compact?.(aborted.signal);
    expect(logs.warn.at(-1)).toMatch(
      new RegExp(`generation=${gen} trigger=commits scope=changed .* aborted=true$`),
    );

    // Failed compaction logs an error and rethrows.
    const probe = await (await connect(join(uri, gen))).openTable("events");
    const optSpy = vi
      .spyOn(Object.getPrototypeOf(probe), "optimize")
      .mockRejectedValueOnce(new Error("boom-s3"));
    probe.close();
    try {
      await expect(index.compact?.(signal)).rejects.toThrow("boom-s3");
      expect(logs.error.at(-1)).toMatch(
        new RegExp(
          `search\\.lance compact failed generation=${gen} trigger=commits scope=changed .* error=boom-s3$`,
        ),
      );
    } finally {
      optSpy.mockRestore();
    }

    // Skipped compaction during an in-progress scrub logs a rate-limited warning.
    const root = await connect(uri);
    const meta = await root.openTable("meta");
    await meta
      .mergeInsert("key")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute(
        makeArrowTable([{ key: "scrub_started_at", value: new Date(clock).toISOString() }], {
          schema: new Schema([
            new Field("key", new Utf8(), false),
            new Field("value", new Utf8(), false),
          ]),
        }),
      );
    meta.close();
    root.close();
    logs.warn.length = 0;
    await index.compact?.(signal);
    await index.compact?.(signal);
    clock += 60_000;
    await index.compact?.(signal);
    expect(logs.warn).toHaveLength(1);
    expect(logs.warn[0]).toMatch(/search\.lance compact skipped reason=scrub_in_progress/);
    // Past the 5-minute rate limit, another warning is emitted.
    clock += 5 * 60_000;
    await index.compact?.(signal);
    expect(logs.warn).toHaveLength(2);
  });

  /** A reader on the version of `events` committed more than `grace` ago, which a commit
   * replaced a moment before the worker compacts. Real time throughout: LanceDB stamps versions
   * with the wall clock, so `clock` follows it here. The reader never reloads: an API instance
   * keeps its version for up to `read_consistency`. */
  async function staleReader(options: Partial<LanceIndexOptions>) {
    const grace = 1_000;
    clock = Date.now();
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const index = await open({
      grace,
      log: {
        info: (l) => logs.info.push(l),
        warn: (l) => logs.warn.push(l),
        error: (l) => logs.error.push(l),
      },
      ...options,
    });
    await commit(index, [replace(1, ["original"])]);
    await pass(index);
    await index.maintain(new AbortController().signal);
    const gen = await index.generation();
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const held = await events.version();
    const read = async () =>
      (await events.query().select(["text"]).toArray()).map((r) => String(r.text)).sort();
    expect(await read()).toEqual(["original"]);
    await Bun.sleep(grace + 200);
    clock = Date.now();
    // Only the held version reads the file "original" is in once this replaces it.
    await commit(index, [replace(1, ["redacted", "extra"])]);
    clock = Date.now();
    logs.info.length = 0;
    return {
      index,
      logs,
      held,
      read,
      versions: async () => (await events.listVersions()).map((v) => v.version),
      close: () => {
        events.close();
        db.close();
      },
    };
  }

  it("removes no version when it optimizes events for its unindexed rows", async () => {
    const reader = await staleReader({ optimizeEvery: 60 * 60_000, optimizeRows: 2 });
    try {
      await reader.index.compact?.(new AbortController().signal);
      expect(reader.logs.info[0]).toContain("trigger=rows scope=events");
      expect(await reader.versions()).toContain(reader.held);
      expect(await reader.read()).toEqual(["original"]);
    } finally {
      reader.close();
    }
  });

  it("keeps the version current until its scheduled compaction, and removes the ones before it", async () => {
    const reader = await staleReader({ optimizeEvery: 0 });
    try {
      await reader.index.maintain(new AbortController().signal);
      expect(reader.logs.info[0]).toContain("trigger=time scope=all");
      const versions = await reader.versions();
      expect(versions).toContain(reader.held);
      // Superseded by the held version more than `grace` ago: no reader is on them.
      expect(versions.filter((v) => v < reader.held)).toEqual([]);
      expect(await reader.read()).toEqual(["original"]);
    } finally {
      reader.close();
    }
  });

  it("decides commit and time triggers without reading indexStats, survives a failed read after them, and retries failed stats probes", async () => {
    const signal = new AbortController().signal;
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const log = {
      info: (l: string) => logs.info.push(l),
      warn: (l: string) => logs.warn.push(l),
      error: (l: string) => logs.error.push(l),
    };
    const index = await open({
      optimizeEvery: 300_000,
      optimizeCommits: 4,
      optimizeRows: 1,
      log,
    });
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(signal);
    logs.info.length = 0;
    logs.warn.length = 0;
    logs.error.length = 0;

    const gen = await index.generation();
    const db = await connect(join(uri, gen));
    const table = await db.openTable("events");
    const spy = vi.spyOn(Object.getPrototypeOf(table), "indexStats");
    try {
      // 1. The commit trigger is decided without indexStats: a read that rejected before the
      // optimize would have skipped it. The two reads are of `events` just before and after it is
      // optimized, and a failure of either is no failure of the pass.
      spy.mockRejectedValueOnce(new Error("stats unavailable"));
      spy.mockRejectedValueOnce(new Error("stats unavailable"));
      await commit(index, [replace(2, ["two"])]);
      await commit(index, [replace(3, ["three"])]);
      await expect(index.compact?.(signal)).resolves.toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(2);
      expect(logs.info.at(-1)).toContain("trigger=commits scope=changed");
      expect(logs.warn).toEqual([expect.stringContaining("search.lance compact stats_failed")]);
      expect(logs.error).toEqual([]);
      spy.mockClear();
      logs.warn.length = 0;

      // 2. Row-only check fails stats probe: logged as warning, does not reject, and retries on
      // the next idle compact() once stats recovers.
      spy.mockRejectedValueOnce(new Error("stats temporarily unavailable"));
      await commit(index, [replace(4, ["four"])]);
      await expect(index.compact?.(signal)).resolves.toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(logs.warn.at(-1)).toContain("search.lance compact stats_failed");
      expect(logs.error).toEqual([]);
      // Idle retry succeeds and compacts events by rows: the probe, then the reads around it.
      await index.compact?.(signal);
      expect(spy).toHaveBeenCalledTimes(4);
      expect(logs.info.at(-1)).toContain("trigger=rows scope=events");
      expect(await unindexedEvents(gen)).toBe(0);

      // 3. The time trigger is decided the same way, and survives the same failed reads.
      spy.mockClear();
      logs.warn.length = 0;
      spy.mockRejectedValueOnce(new Error("stats still unavailable"));
      spy.mockRejectedValueOnce(new Error("stats still unavailable"));
      await commit(index, [replace(5, ["five"])]);
      clock += 300_000;
      await expect(index.compact?.(signal)).resolves.toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(2);
      expect(logs.info.some((l) => l.includes("trigger=time scope=all"))).toBe(true);
      expect(logs.warn).toHaveLength(1);
      expect(logs.warn[0]).toContain("search.lance compact stats_failed");
      expect(logs.error).toEqual([]);
    } finally {
      spy.mockRestore();
      table.close();
      db.close();
    }
  });

  it("runs scheduled full pruning even under frequent commit compactions and retries failed meta optimize", async () => {
    clock = Date.now();
    const signal = new AbortController().signal;
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const log = {
      info: (l: string) => logs.info.push(l),
      warn: (l: string) => logs.warn.push(l),
      error: (l: string) => logs.error.push(l),
    };
    const index = await open({ optimizeEvery: 300_000, optimizeCommits: 4, log });
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    await index.maintain(signal);
    logs.info.length = 0;

    const gen = await index.generation();
    const db = await connect(join(uri, gen));
    const calls = await db.openTable("llm_calls");
    const startVersions = (await calls.listVersions()).length;
    expect(startVersions).toBeGreaterThan(1);
    try {
      // Ten commit-triggered bursts 2m apart (20m total > 15m grace and > 5m optimizeEvery):
      // commit compactions do not reset optimized_at, so scheduled full passes still prune quiet
      // tables like llm_calls.
      for (let n = 0; n < 10; n++) {
        clock += 120_000;
        await commit(index, [replace(2 + n * 2, ["more"])]);
        await commit(index, [replace(3 + n * 2, ["more"])]);
        await index.compact?.(signal);
      }
      const endVersions = (await calls.listVersions()).length;
      const triggers = logs.info
        .map((line) => line.match(/trigger=(\w+)/)?.[1])
        .filter((t): t is string => t !== undefined);
      expect(triggers).toContain("commits");
      expect(triggers).toContain("time");
      expect(endVersions).toBeLessThan(startVersions);

      // If meta-table optimize fails after a full pass advances optimized_at, the next idle pass
      // retries meta cleanup without waiting for another commit or optimizeEvery.
      logs.info.length = 0;
      logs.error.length = 0;
      clock += 300_000;
      const proto = Object.getPrototypeOf(calls);
      const original = proto.optimize;
      let failedMeta = false;
      const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
        this: { name?: string },
        options,
      ) {
        if (!failedMeta && this.name === "meta") {
          failedMeta = true;
          throw new Error("meta boom");
        }
        return original.call(this, options);
      });
      try {
        await expect(index.maintain(signal)).rejects.toThrow("meta boom");
        expect(logs.error.at(-1)).toContain("search.lance compact failed table=meta");
        logs.info.length = 0;
        // Idle retry: generation tables are already clean, but meta optimize still retries.
        await index.maintain(signal);
        expect(logs.info).toHaveLength(1);
        expect(logs.info[0]).toMatch(/^search\.lance compact table=meta duration_ms=\d+$/);
        // Subsequent idle pass does nothing.
        logs.info.length = 0;
        await index.maintain(signal);
        expect(logs.info).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    } finally {
      calls.close();
      db.close();
    }
  });

  it("establishes a fresh baseline for scrubbed 0.36.1 tables instead of inheriting stale positional versions", async () => {
    const signal = new AbortController().signal;
    const index = await open({ optimizeEvery: 60 * 60_000, optimizeCommits: 100 });
    await commit(index, [replace(1, ["seed"])]);
    for (let n = 2; n <= 10; n++) await commit(index, [replace(n, ["legacy data"])]);
    await pass(index);
    await index.maintain(signal);
    const gen = await index.generation();

    // Capture pre-scrub positional versions (high version on events), then scrub so events is
    // replaced by events_<suffix> starting at a much lower version, and restore the stale
    // positional CSV that real 0.36.1 left behind after a scrub.
    const db = await connect(join(uri, gen));
    const root = await connect(uri);
    const meta = await root.openTable("meta");
    try {
      const preScrubPositional = (
        await Promise.all(
          ["events", "sessions", "llm_calls", "cursors", "seen", "changes"].map(async (k) => {
            const t = await db.openTable(k);
            try {
              return String(await t.version());
            } finally {
              t.close();
            }
          }),
        )
      ).join(",");
      const oldEventsBaseline = Number(preScrubPositional.split(",")[0]);

      await index.scrub(signal);
      await meta
        .mergeInsert("key")
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute(
          makeArrowTable([{ key: `${gen}.optimized_versions`, value: preScrubPositional }], {
            schema: new Schema([
              new Field("key", new Utf8(), false),
              new Field("value", new Utf8(), false),
            ]),
          }),
        );

      const eventsName = String(
        (await meta.query().where(`key = '${gen}.table.events'`).toArray())[0]?.value,
      );
      expect(eventsName).toMatch(/^events_/);
      const copied = await db.openTable(eventsName);
      const copyVersion = await copied.version();
      copied.close();
      expect(oldEventsBaseline).toBeGreaterThan(copyVersion + 4);

      const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
      const upgraded = await open({
        optimizeEvery: 60 * 60_000,
        optimizeCommits: 4,
        log: {
          info: (l) => logs.info.push(l),
          warn: (l) => logs.warn.push(l),
          error: (l) => logs.error.push(l),
        },
      });
      // First pass establishes a fresh named baseline for the scrubbed tables instead of mapping
      // the stale positional number (oldEventsBaseline) onto events_<suffix>.
      await upgraded.compact?.(signal);
      // This handle never reloads: read what the worker wrote since.
      await meta.checkoutLatest();
      const repaired = String(
        (await meta.query().where(`key = '${gen}.optimized_versions'`).toArray())[0]?.value,
      );
      expect(repaired).toContain(`${eventsName}:${copyVersion}`);

      // Two pages (+4 versions on events_<suffix>) now trigger compaction right away.
      await commit(upgraded, [replace(11, ["one"])]);
      await commit(upgraded, [replace(12, ["two"])]);
      await upgraded.compact?.(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      expect(logs.info.some((l) => l.includes("trigger=commits"))).toBe(true);
    } finally {
      meta.close();
      root.close();
      db.close();
    }
  });

  it("counts commits against a schema-1 five-table positional baseline", async () => {
    const signal = new AbortController().signal;
    const first = await open();
    await commit(first, [replace(1, ["schema one"])]);
    await pass(first);
    const gen = await first.generation();
    const db = await connect(join(uri, gen));
    const root = await connect(uri);
    const meta = await root.openTable("meta");
    const names = ["events", "sessions", "cursors", "seen", "changes"];
    const tables = await Promise.all(names.map((name) => db.openTable(name)));
    try {
      const after = await Promise.all(tables.map((t) => t.version()));
      await db.dropTable("llm_calls");
      await meta
        .mergeInsert("key")
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute(
          makeArrowTable(
            [
              {
                key: `${gen}.config`,
                value: JSON.stringify({
                  schema: "seshi/search-lance/1",
                  events: JSON.stringify([...EVENTS].sort()),
                }),
              },
              { key: `${gen}.optimized_at`, value: new Date(clock).toISOString() },
              {
                key: `${gen}.optimized_versions`,
                value: after.map((v, i) => (i === 0 ? v - 2 : v)).join(","),
              },
            ],
            {
              schema: new Schema([
                new Field("key", new Utf8(), false),
                new Field("value", new Utf8(), false),
              ]),
            },
          ),
        );
      const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
      const upgraded = await open({
        optimizeEvery: 60 * 60_000,
        optimizeCommits: 2,
        log: {
          info: (l) => logs.info.push(l),
          warn: (l) => logs.warn.push(l),
          error: (l) => logs.error.push(l),
        },
      });
      await upgraded.compact?.(signal);
      expect(
        logs.info.some((l) => l.includes(`generation=${gen}`) && l.includes("trigger=commits")),
      ).toBe(true);
    } finally {
      for (const table of tables) table.close();
      meta.close();
      root.close();
      db.close();
    }
  });

  it("records the exact version optimize produced so a concurrent writer's commit is not swallowed", async () => {
    const signal = new AbortController().signal;
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const worker = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      optimizeRows: 2,
      readConsistency: 0,
      log: {
        info: (l) => logs.info.push(l),
        warn: (l) => logs.warn.push(l),
        error: (l) => logs.error.push(l),
      },
    });
    await commit(worker, [replace(1, ["seed"])]);
    await pass(worker);
    await worker.maintain(signal);
    logs.info.length = 0;

    const second = await open({ readConsistency: 0 });
    await commit(worker, [replace(2, ["two", "three"])]);
    const gen = await worker.generation();
    const db = await connect(join(uri, gen), { readConsistencyInterval: 0 });
    const events = await db.openTable("events");
    const root = await connect(uri);
    const meta = await root.openTable("meta");
    const proto = Object.getPrototypeOf(events);
    const original = proto.optimize;
    const spy = vi.spyOn(proto, "optimize").mockImplementationOnce(async function (
      this: unknown,
      options,
    ) {
      const result = await original.call(this, options);
      await commit(second, [replace(3, ["four", "five"])]);
      return result;
    });
    try {
      await worker.compact?.(signal);
      const current = await events.version();
      const notes = await meta.query().where(`key = '${gen}.optimized_versions'`).toArray();
      const entry = String(notes[0]?.value)
        .split(",")
        .find((p) => p.startsWith("events:"));
      const baseline = Number(entry?.split(":")[1]);
      // Baseline recorded the version optimize produced, strictly below the concurrent commit.
      expect(baseline).toBeLessThan(current);
      // Next compact sees the concurrent write's unindexed rows and compacts them.
      await worker.compact?.(signal);
      expect((await events.indexStats("text_idx"))?.numUnindexedRows).toBe(0);
      expect(logs.info.filter((l) => l.includes("trigger=rows scope=events"))).toHaveLength(2);
    } finally {
      spy.mockRestore();
      meta.close();
      root.close();
      events.close();
      db.close();
    }
  });

  it("does not swallow a concurrent writer's commit during a commit-triggered compaction", async () => {
    const signal = new AbortController().signal;
    const worker = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 4,
      optimizeRows: 10_000,
      readConsistency: 0,
    });
    await commit(worker, [replace(1, ["seed"])]);
    await pass(worker);
    await worker.maintain(signal);

    const second = await open({ readConsistency: 0 });
    await commit(worker, [replace(2, ["two"])]);
    await commit(worker, [replace(3, ["three"])]);
    const gen = await worker.generation();
    const db = await connect(join(uri, gen), { readConsistencyInterval: 0 });
    const events = await db.openTable("events");
    const root = await connect(uri);
    const meta = await root.openTable("meta");
    const proto = Object.getPrototypeOf(events);
    const original = proto.optimize;
    let raced = false;
    const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: { name?: string },
      options,
    ) {
      const result = await original.call(this, options);
      if (!raced && this.name === "events") {
        raced = true;
        await commit(second, [replace(4, ["raced-four"])]);
        await commit(second, [replace(5, ["raced-five"])]);
      }
      return result;
    });
    try {
      await worker.compact?.(signal);
      const current = await events.version();
      const notes = await meta.query().where(`key = '${gen}.optimized_versions'`).toArray();
      const entry = String(notes[0]?.value)
        .split(",")
        .find((p) => p.startsWith("events:"));
      const baseline = Number(entry?.split(":")[1]);
      expect(baseline).toBeLessThan(current);
      expect(current - baseline).toBeGreaterThanOrEqual(4);
      // Next compact picks up the raced commits immediately.
      await worker.compact?.(signal);
      expect((await events.indexStats("text_idx"))?.numUnindexedRows).toBe(0);
    } finally {
      spy.mockRestore();
      meta.close();
      root.close();
      events.close();
      db.close();
    }
  });

  /** A worker with one session indexed and one more committed, and a second writer whose commit
   * lands under the worker's next `optimize()` of `events`: after the worker opened the table,
   * before LanceDB indexes it. Compaction has nothing to merge here (one indexed fragment, one
   * not), so LanceDB indexes the version the worker opened and commits that index above the
   * second writer's commit, without its row. No version is newer than the one optimize wrote.
   * `every` leaves one such row behind every optimize of `events`. JS cannot reach the window a
   * race needs once compaction has fragments to merge, so after the first, the second writer
   * commits a session of one row just after the optimize, and the optimizing handle then loads
   * it: the row sits under the version that handle reports, outside the index, as a race leaves
   * it. `skip` races none, and makes every optimize of `events` do nothing, as Lance 14.0.2 does
   * when it skips an index whose version it does not support. */
  async function racedOptimize(
    initial: "once" | "every" | "skip" = "once",
    secondOptions: Partial<LanceIndexOptions> = {},
    workerOptions: Partial<LanceIndexOptions> = {},
  ) {
    let mode = initial;
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const worker = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      optimizeRows: 2,
      log: {
        info: (l) => logs.info.push(l),
        warn: (l) => logs.warn.push(l),
        error: (l) => logs.error.push(l),
      },
      ...workerOptions,
    });
    await commit(worker, [replace(1, ["seed"])]);
    await pass(worker);
    await worker.maintain(new AbortController().signal);
    logs.info.length = 0;

    const second = await open(secondOptions);
    await commit(worker, [replace(2, ["two", "three"])]);
    const gen = await worker.generation();
    const db = await connect(join(uri, gen), { readConsistencyInterval: 0 });
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.optimize;
    let races = 0;
    let racing = false;
    /** How many times `events` was optimized, by either writer. */
    let optimized = 0;
    const race = async (text: string) => {
      racing = true;
      try {
        await commit(second, [replace(3 + races, [text])]);
      } finally {
        racing = false;
      }
      races++;
    };
    const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: { name?: string; checkoutLatest(): Promise<void> },
      options,
    ) {
      if (this.name !== "events" || racing) return original.call(this, options);
      optimized++;
      if (mode === "skip") return undefined;
      if (races === 0) {
        await race("four");
        return original.call(this, options);
      }
      const stats = await original.call(this, options);
      if (mode === "every") {
        await race(`race ${races}`);
        await this.checkoutLatest();
      }
      return stats;
    });
    const meta = async (key: string) => {
      const root = await connect(uri);
      const table = await root.openTable("meta");
      try {
        const rows = await table.query().where(`key = '${gen}.${key}'`).toArray();
        return rows[0]?.value as string | undefined;
      } finally {
        table.close();
        root.close();
      }
    };
    return {
      worker,
      second,
      logs,
      gen,
      meta,
      optimized: () => optimized,
      /** From now on, no more commits under an optimize. */
      stopRacing: () => {
        mode = "once";
      },
      current: () => events.version(),
      /** Every version of `events` still on disk. */
      versions: async () => (await events.listVersions()).map((v) => v.version),
      unindexed: async () => (await events.indexStats("text_idx"))?.numUnindexedRows,
      /** The version of `events` that `meta` records as compacted. */
      recorded: async () =>
        Number(
          String(await meta("optimized_versions"))
            .split(",")
            .find((p) => p.startsWith("events:"))
            ?.split(":")[1],
        ),
      close: () => {
        spy.mockRestore();
        events.close();
        db.close();
      },
    };
  }

  it("indexes on the next pass the rows another writer committed under an optimize", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize();
    try {
      await race.worker.compact?.(signal);
      expect(race.logs.info.at(-1)).toContain("trigger=rows scope=events");
      // The second writer's row is in no index, under the version the optimize wrote, which
      // `meta` records as compacted. Search still finds the row by scanning.
      expect(await race.unindexed()).toBe(1);
      expect(await race.recorded()).toBe(await race.current());
      expect(await names(race.worker, "four")).toEqual(["s3"]);
      expect(race.logs.warn).toHaveLength(1);
      expect(race.logs.warn[0]).toMatch(
        new RegExp(
          `^search\\.lance compact left_unindexed generation=${race.gen} table=events unindexed_rows=1 version_before=\\d+ version_after=\\d+$`,
        ),
      );

      // The next pass reads the index again and indexes the row, though it is fewer than
      // optimizeRows (2), and removes no version doing so.
      const kept = await race.versions();
      await race.worker.compact?.(signal);
      expect(await race.unindexed()).toBe(0);
      expect(race.logs.info.at(-1)).toMatch(
        /trigger=rows scope=events versions_advanced=\d+ unindexed_rows=1 /,
      );
      expect(await race.versions()).toEqual(expect.arrayContaining(kept));
      expect(await race.recorded()).toBe(await race.current());

      // Settled: an idle pass does nothing, and nothing more was reported.
      const lines = race.logs.info.length;
      await race.worker.compact?.(signal);
      expect(race.logs.info).toHaveLength(lines);
      expect(race.logs.warn).toHaveLength(1);
    } finally {
      race.close();
    }
  });

  it("indexes them after a scheduled compaction too, which still counts as the hourly one", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize();
    try {
      const before = await race.meta("optimized_at");
      clock += 60 * 60_000;
      await race.worker.maintain(signal);
      expect(race.logs.info.some((l) => l.includes("trigger=time scope=all"))).toBe(true);
      const scheduled = await race.meta("optimized_at");
      expect(scheduled).not.toBe(before);
      expect(await race.unindexed()).toBe(1);
      expect(race.logs.warn).toHaveLength(1);
      expect(race.logs.warn[0]).toContain(
        `search.lance compact left_unindexed generation=${race.gen} table=events unindexed_rows=1 `,
      );

      // The next pass optimizes `events` alone, and leaves the hourly compaction where it was.
      await race.worker.maintain(signal);
      expect(await race.unindexed()).toBe(0);
      expect(race.logs.info.at(-1)).toMatch(
        /trigger=rows scope=events versions_advanced=\d+ unindexed_rows=1 /,
      );
      expect(await race.meta("optimized_at")).toBe(scheduled);
      expect(race.logs.warn).toHaveLength(1);
    } finally {
      race.close();
    }
  });

  it("finds the rows on the hourly pass when a restart lost the recheck", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize();
    try {
      // A race under the scheduled compaction leaves every table at its baseline: `events`
      // first, then the tables the second writer also committed to.
      clock += 60 * 60_000;
      await race.worker.maintain(signal);
      expect(await race.unindexed()).toBe(1);
    } finally {
      race.close();
    }
    for (const index of opened.splice(0)) await index.close();

    // A new worker knows of no recheck, and nothing is past its baseline.
    const { worker, logs } = await reopened();
    const compactions = () => logs.info.filter((l) => l.includes(" trigger="));
    await worker.compact?.(signal);
    expect(await unindexedEvents(race.gen)).toBe(1);
    expect(logs.info).toEqual([]);
    // An hour on, it reads the index though nothing changed, and compacts.
    clock += 60 * 60_000;
    await worker.compact?.(signal);
    expect(await unindexedEvents(race.gen)).toBe(0);
    expect(compactions()).toEqual([
      expect.stringMatching(/trigger=time scope=all versions_advanced=0 unindexed_rows=1 /),
    ]);
    // Once an hour: idle passes, then the next hour with nothing left, compact nothing.
    for (let i = 0; i < 3; i++) await worker.compact?.(signal);
    clock += 60 * 60_000;
    await worker.compact?.(signal);
    expect(compactions()).toHaveLength(1);
    expect(logs.warn).toEqual([]);
  });

  it("drops the recheck once another worker has indexed the rows, though other tables still changed", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize("once", { optimizeRows: 1 });
    try {
      await race.worker.compact?.(signal);
      expect(await race.unindexed()).toBe(1);
      // The other worker optimizes `events` alone. `sessions` stays past its baseline, so the
      // generation still has changes.
      await race.second.compact?.(signal);
      expect(await race.unindexed()).toBe(0);
      const optimized = race.optimized();

      // Nothing is left to index: no optimize, and no `unindexed_rows=1` that is not there.
      const lines = race.logs.info.length;
      await race.worker.compact?.(signal);
      await race.worker.compact?.(signal);
      expect(race.optimized()).toBe(optimized);
      expect(race.logs.info).toHaveLength(lines);
      expect(race.logs.warn).toHaveLength(1);
    } finally {
      race.close();
    }
  });

  it("drops the recheck of a table a scrub replaced", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize();
    try {
      await race.worker.compact?.(signal);
      expect(await race.unindexed()).toBe(1);
      await race.worker.scrub(signal);
      expect(await unindexedEvents(race.gen)).toBe(0);
      // One row in the copy, fewer than optimizeRows (2): the next pass leaves it.
      await commit(race.worker, [replace(9, ["after the scrub"])]);
      const optimized = race.optimized();
      const lines = race.logs.info.length;
      await race.worker.compact?.(signal);
      expect(race.logs.info).toHaveLength(lines);
      expect(race.optimized()).toBe(optimized);
      expect(await unindexedEvents(race.gen)).toBe(1);
    } finally {
      race.close();
    }
  });

  it("forgets the recheck of a generation that is no longer live or being built", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize();
    const state = race.worker as unknown as { recheck: Map<string, string> };
    try {
      await race.worker.compact?.(signal);
      expect(state.recheck.has(race.gen)).toBe(true);
      const next = await race.worker.reset();
      await commit(race.worker, [replace(9, ["new generation"])]);
      await pass(race.worker);
      await race.worker.compact?.(signal);
      expect(await race.worker.generation()).toBe(next);
      expect(state.recheck.has(race.gen)).toBe(false);
    } finally {
      race.close();
    }
  });

  it("leaves rows LanceDB skipped to the hourly pass, at most one optimize an hour", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize("skip");
    try {
      await race.worker.compact?.(signal);
      expect(race.logs.info.at(-1)).toContain("trigger=rows scope=events");
      expect(race.optimized()).toBe(1);
      // LanceDB indexed none of the 2 rows and wrote no version. No second writer is involved,
      // and the worker reports what it saw the same way.
      expect(await race.unindexed()).toBe(2);
      const version = await race.current();
      expect(race.logs.warn).toEqual([
        `search.lance compact left_unindexed generation=${race.gen} table=events unindexed_rows=2 version_before=${version} version_after=${version}`,
      ]);

      // It made no headway, so another optimize would make none either: idle passes leave it.
      for (let i = 0; i < 8; i++) await race.worker.compact?.(signal);
      expect(race.optimized()).toBe(1);
      // Each hour, one optimize: the full pass the rows one left owed, then the hourly read's.
      for (let hour = 1; hour <= 3; hour++) {
        clock += 60 * 60_000;
        for (let i = 0; i < 3; i++) await race.worker.compact?.(signal);
        expect(race.optimized()).toBe(1 + hour);
      }
      expect(race.logs.info.filter((l) => l.includes("trigger=time scope=all"))).toHaveLength(3);
      expect(race.logs.warn.filter((l) => l.includes("compact left_unindexed "))).toHaveLength(4);
      expect(race.logs.error).toEqual([]);
    } finally {
      race.close();
    }
  });

  it("optimizes again within minutes when a raced optimize leaves a replacement outside the index and searches read the index alone", async () => {
    const signal = new AbortController().signal;
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const worker = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      optimizeRows: 2,
      scanRows: 3,
      log: {
        info: (l) => logs.info.push(l),
        warn: (l) => logs.warn.push(l),
        error: (l) => logs.error.push(l),
      },
    });
    // One commit, so one fragment: a later optimize has nothing to merge under the race.
    await commit(worker, [replace(1, ["common original"]), replace(3, ["steady"])]);
    await pass(worker);
    await worker.maintain(signal);
    const gen = await worker.generation();
    logs.info.length = 0;
    const second = await open();
    const reader = await open({ readOnly: true, scanRows: 3 });
    const scanning = await open({ readOnly: true, scanRows: 100 });

    // While the worker optimizes the page it just committed, a second writer replaces s1, which
    // is in the index, and commits three more sessions. The optimize ran on the version it
    // opened: it started with two rows to index and leaves four.
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.optimize;
    let race = true;
    const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: { name?: string },
      options,
    ) {
      if (this.name === "events" && race) {
        race = false;
        await commit(second, [
          { ...replace(1, ["common replacement"], { traces: [H(500)] }), read_at: 2 },
          replace(5, ["new"]),
          replace(6, ["new"]),
          replace(7, ["new"]),
        ]);
      }
      return original.call(this, options);
    });
    try {
      await commit(worker, [replace(9, ["page"]), replace(10, ["page"])]);
      await worker.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(4);
      expect(logs.warn).toHaveLength(1);
      expect(logs.warn[0]).toContain("compact left_unindexed ");
      // Four rows is past the reader's scanRows, so its searches read the index alone. The old
      // text of s1 is gone and the new one is outside the index: s1 cannot be found at all.
      expect(await names(scanning, "common")).toEqual(["s1"]);
      expect(await names(reader, "common")).toEqual([]);
      expect(await names(reader, "original")).toEqual([]);

      // That optimize made no headway, so the next is not for the next pass, as a recheck
      // would be. It is due a minute later, not at the hourly compaction.
      const before = logs.info.length;
      await worker.maintain(signal);
      clock += 59_999;
      await worker.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(4);
      expect(logs.info).toHaveLength(before);
      clock += 1;
      await worker.maintain(signal);
      expect(await unindexedEvents(gen)).toBe(0);
      expect(logs.info.at(-1)).toMatch(
        /trigger=rows scope=events versions_advanced=\d+ unindexed_rows=4 /,
      );
      expect(await names(reader, "common")).toEqual(["s1"]);
      expect(logs.error).toEqual([]);
    } finally {
      spy.mockRestore();
      events.close();
      db.close();
    }
  });

  it("retries an optimize that keeps making no headway after a wait that doubles, and once an hour in the end", async () => {
    const signal = new AbortController().signal;
    // Two rows stay outside the index whatever the worker does, and a search scans one.
    const race = await racedOptimize("skip", {}, { scanRows: 1 });
    try {
      await race.worker.maintain(signal);
      expect(race.optimized()).toBe(1);
      expect(await race.unindexed()).toBe(2);
      // A pass a minute, for three hours: the minutes at which `events` was optimized again.
      const at: number[] = [];
      for (let minute = 1; minute <= 180; minute++) {
        clock += 60_000;
        const before = race.optimized();
        await race.worker.maintain(signal);
        if (race.optimized() > before) at.push(minute);
        expect(race.optimized() - before).toBeLessThanOrEqual(1);
      }
      // After 1, 2, 4, 8 and 16 minutes. The next would be 32 minutes on, and the hourly
      // compaction comes first: from then on the two are one compaction an hour.
      expect(at).toEqual([1, 3, 7, 15, 31, 60, 120, 180]);
      expect(await race.unindexed()).toBe(2);
      expect(race.logs.error).toEqual([]);
    } finally {
      race.close();
    }
  });

  it("retries a minute after an optimize between pages made no headway, not at once at the pass's end", async () => {
    const signal = new AbortController().signal;
    // Three rows LanceDB leaves out of `text_idx` on every optimize, and a search scans one.
    const gen = await indexedWithUnindexed(3);
    breakTextIndex(gen, "covering");
    const worker = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      optimizeRows: 3,
      scanRows: 1,
    });
    const spy = await optimizes(gen);
    try {
      // Between two pages the rows are due by their count, and the optimize indexes none.
      await worker.afterCommit?.(signal);
      expect(spy.events()).toBe(1);
      expect(await unindexedEvents(gen)).toBe(3);
      // The pass's own upkeep follows at once. The same rows are still there by their count,
      // and it leaves them to the retry: a second optimize here would double the retry's wait.
      await worker.maintain(signal);
      expect(spy.events()).toBe(1);
      clock += 59_999;
      await worker.maintain(signal);
      expect(spy.events()).toBe(1);
      clock += 1;
      await worker.maintain(signal);
      expect(spy.events()).toBe(2);
      // The one after waits two minutes.
      clock += 119_999;
      await worker.maintain(signal);
      expect(spy.events()).toBe(2);
      clock += 1;
      await worker.maintain(signal);
      expect(spy.events()).toBe(3);

      // Rows committed since are another matter: they are due by their count at once.
      await commit(worker, [replace(9, ["later"])]);
      await worker.afterCommit?.(signal);
      expect(spy.events()).toBe(4);
    } finally {
      spy.restore();
    }
  });

  it("runs a due retry between pages though scanRows is below optimizeRows and the rows are fewer", async () => {
    const signal = new AbortController().signal;
    // Three rows LanceDB leaves out of `text_idx` on every optimize: more than a search scans,
    // and fewer than start a compaction by their count.
    const gen = await indexedWithUnindexed(3);
    breakTextIndex(gen, "covering");
    const worker = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      optimizeRows: 10,
      scanRows: 1,
    });
    const spy = await optimizes(gen);
    try {
      // The hourly read finds them, and its compaction indexes none.
      clock += 60 * 60_000;
      await worker.maintain(signal);
      expect(spy.events()).toBe(1);
      expect(await unindexedEvents(gen)).toBe(3);
      // The retry is due a minute later, and a pass's pages may run it.
      clock += 59_999;
      await worker.afterCommit?.(signal);
      expect(spy.events()).toBe(1);
      clock += 1;
      await worker.afterCommit?.(signal);
      expect(spy.events()).toBe(2);
    } finally {
      spy.restore();
    }
  });

  it("keeps a retry's wait when the read after its optimize fails, and still optimizes rows committed since", async () => {
    const signal = new AbortController().signal;
    // Three rows LanceDB leaves out of `text_idx` on every optimize, and a search scans one.
    const gen = await indexedWithUnindexed(3);
    breakTextIndex(gen, "covering");
    const worker = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      optimizeRows: 3,
      scanRows: 1,
    });
    // The read of `text_idx` straight after an optimize of `events` fails while `failing`.
    let failing = false;
    let failNext = false;
    const restore = await statsHook(gen, async (name, read) => {
      if (name === "text_idx" && failNext) {
        failNext = false;
        throw new Error("stats transport failed");
      }
      return read();
    });
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.optimize;
    events.close();
    db.close();
    let optimized = 0;
    const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: { name?: string },
      options,
    ) {
      const done = await original.call(this, options);
      if (this.name === "events") {
        optimized++;
        if (failing) failNext = true;
      }
      return done;
    });
    try {
      // Between two pages the rows are due by their count, and the optimize indexes none.
      await worker.afterCommit?.(signal);
      expect(optimized).toBe(1);
      // The retry a minute later runs, and the read after it fails.
      clock += 60_000;
      failing = true;
      await worker.maintain(signal);
      failing = false;
      expect(optimized).toBe(2);
      expect(await unindexedEvents(gen)).toBe(3);
      // The table has not changed: the recheck that failed read set waits for the next retry,
      // two minutes on, and does not optimize the same rows on the next pass.
      await worker.maintain(signal);
      await worker.afterCommit?.(signal);
      expect(optimized).toBe(2);
      clock += 119_999;
      await worker.maintain(signal);
      expect(optimized).toBe(2);
      clock += 1;
      await worker.maintain(signal);
      expect(optimized).toBe(3);

      // Rows committed since are due by their count at once.
      await commit(worker, [replace(9, ["later"])]);
      await worker.afterCommit?.(signal);
      expect(optimized).toBe(4);
    } finally {
      spy.mockRestore();
      restore();
    }
  });

  it("leaves rows a search still scans to the hourly compaction when an optimize makes no headway", async () => {
    const signal = new AbortController().signal;
    // The same two rows, and a search scans up to two: nothing waits on the index.
    const race = await racedOptimize("skip", {}, { scanRows: 2 });
    try {
      await race.worker.maintain(signal);
      expect(race.optimized()).toBe(1);
      for (let minute = 1; minute < 60; minute++) {
        clock += 60_000;
        await race.worker.maintain(signal);
      }
      expect(race.optimized()).toBe(1);
      clock += 60_000;
      await race.worker.maintain(signal);
      expect(race.optimized()).toBe(2);
    } finally {
      race.close();
    }
  });

  it("scans a table whose full-text index LanceDB no longer lists up to scanRows, and is unavailable past that", async () => {
    // Three rows, and a full-text index of a format this LanceDB does not support.
    const gen = await indexedWithUnindexed(2);
    breakTextIndex(gen, "unsupported");
    const few = await open({ readOnly: true, scanRows: 3 });
    expect(await sorted(few, "row")).toEqual(["s2", "s3"]);
    // A later page is decided the same way.
    expect(await names(few, "row", { offset: 1, limit: 1 })).toHaveLength(1);
    const warned: string[] = [];
    const many = await open({
      readOnly: true,
      scanRows: 2,
      log: { info: () => {}, warn: (l) => warned.push(l), error: () => {} },
    });
    await expect(names(many, "row")).rejects.toThrow(
      /has no full-text index this seshi can read, and 3 records are more than a search scans \(search\.lance\.scan_rows = 2\)/,
    );
    await expect(names(many, "row")).rejects.toBeInstanceOf(IndexUnavailable);
    expect(warned).toEqual([
      `search.lance scan index_unavailable generation=${gen} rows=3 scan_rows=2`,
    ]);
    await expect(names(many, "row", { offset: 1 })).rejects.toBeInstanceOf(IndexUnavailable);
    // scanRows 0 never scans, so it has nothing to answer from.
    const never = await open({ readOnly: true, scanRows: 0 });
    await expect(names(never, "row")).rejects.toBeInstanceOf(IndexUnavailable);
    // Unset, it scans a tail only below optimizeRows (here 1 row), and a table with no
    // full-text index up to 20,000 rows: a rolling deploy keeps answering, not 503.
    const unset = await open({ readOnly: true, optimizeRows: 2 });
    expect(await sorted(unset, "row")).toEqual(["s2", "s3"]);
  });

  it("scans a table with no readable full-text index up to 20,000 rows while scanRows is unset", async () => {
    const signal = new AbortController().signal;
    const first = await open();
    await commit(first, [replace(1, ["seed"])]);
    await pass(first);
    await first.maintain(signal);
    // 20,000 rows in all, and a full-text index this LanceDB does not support.
    await commit(first, [
      replace(
        2,
        Array.from({ length: 19_999 }, (_, i) => `bulk row ${i}`),
      ),
    ]);
    const gen = await first.generation();
    for (const index of opened.splice(0)) await index.close();
    breakTextIndex(gen, "unsupported");
    const reader = await open({ readOnly: true });
    expect(await sorted(reader, "row")).toEqual(["s2"]);

    // One row more is past it.
    const second = await open();
    await commit(second, [replace(3, ["one more row"])]);
    for (const index of opened.splice(0)) await index.close();
    breakTextIndex(gen, "unsupported");
    const warned: string[] = [];
    const past = await open({
      readOnly: true,
      log: { info: () => {}, warn: (l) => warned.push(l), error: () => {} },
    });
    await expect(names(past, "row")).rejects.toBeInstanceOf(IndexUnavailable);
    expect(warned).toEqual([
      `search.lance scan index_unavailable generation=${gen} rows=20001 scan_rows=20000`,
    ]);
  });

  it("is unavailable for a missing full-text index though another index's count cannot be read", async () => {
    const first = await open();
    await commit(first, [
      replace(1, ["zebra one"]),
      replace(2, ["common two"]),
      replace(3, ["common three"]),
    ]);
    await pass(first);
    await first.maintain(new AbortController().signal);
    const gen = await first.generation();
    for (const index of opened.splice(0)) await index.close();
    // `common OR zeb*` reads both full-text indexes. LanceDB no longer lists `text_idx`, and
    // the read of `text_prefix_idx`'s count fails.
    breakTextIndex(gen, "unsupported", "text_idx");
    const q = "common OR zeb*";
    const warned: string[] = [];
    const log = { info: () => {}, warn: (l: string) => warned.push(l), error: () => {} };
    const many = await open({ readOnly: true, scanRows: 1, log });
    const few = await open({ readOnly: true, scanRows: 3 });
    const restore = await statsHook(gen, async (name, read) => {
      if (name === "text_prefix_idx") throw new Error("stats transport failed");
      return read();
    });
    try {
      // The failed count must not hide the missing index. Read from the index alone, this
      // search would answer with no session and no error. Three records are more than it
      // scans, so it says the index cannot be read, on every page.
      await expect(names(many, q)).rejects.toThrow(
        /has no full-text index this seshi can read, and 3 records are more than a search scans/,
      );
      await expect(names(many, q, { offset: 1 })).rejects.toBeInstanceOf(IndexUnavailable);
      expect(warned).toEqual([
        `search.lance scan index_unavailable generation=${gen} rows=3 scan_rows=1`,
      ]);
      // A table of up to scanRows records is scanned, and every match is found.
      expect(await sorted(few, q)).toEqual(["s1", "s2", "s3"]);
    } finally {
      restore();
    }
  });

  it.each([
    { broken: "text_idx", answered: ["com*"], refused: ["common", "common -unrel*", "common co*"] },
    { broken: "text_prefix_idx", answered: ["common", "common -unrel*"], refused: ["com*"] },
  ])(
    "answers a query that does not read $broken while LanceDB cannot read it",
    async ({ broken, answered, refused }) => {
      const first = await open();
      await commit(first, [
        replace(1, ["common one"]),
        replace(2, ["common two"]),
        replace(3, ["common three"]),
      ]);
      await pass(first);
      await first.maintain(new AbortController().signal);
      const gen = await first.generation();
      for (const index of opened.splice(0)) await index.close();
      breakTextIndex(gen, "unsupported", broken);
      const warned: string[] = [];
      // Three rows are more than this search scans, so it cannot fall back on scanning them.
      const reader = await open({
        readOnly: true,
        scanRows: 1,
        log: { info: () => {}, warn: (l) => warned.push(l), error: () => {} },
      });
      // The index each of these reads is whole: the other one changes nothing in their answers.
      for (const q of answered) expect(await sorted(reader, q)).toEqual(["s1", "s2", "s3"]);
      expect(warned).toEqual([]);
      // Only a query that reads the missing index has nothing to answer from.
      for (const q of refused) {
        await expect(names(reader, q)).rejects.toBeInstanceOf(IndexUnavailable);
      }
      expect(warned).toEqual([
        `search.lance scan index_unavailable generation=${gen} rows=3 scan_rows=1`,
      ]);
    },
  );

  it("answers a prefix from its own index while the other full-text index is behind", async () => {
    const signal = new AbortController().signal;
    // LanceDB skips `text_idx` on every optimize, and keeps `text_prefix_idx` current.
    const gen = await indexedWithUnindexed(2);
    breakTextIndex(gen, "covering");
    const { worker } = await reopened();
    await worker.compact?.(signal);
    expect(await unindexedEvents(gen)).toBe(2);
    const reader = await open({ readOnly: true, scanRows: 1 });
    const answer = (q: string) =>
      reader.query({
        match: tree(q),
        viewer: LOCAL_VIEWER,
        sort: "recent",
        limit: 20,
        offset: 0,
        matches: 0,
      });
    // `row` reads `text_idx`, two rows behind and past scanRows: partial, without them.
    expect(await answer("row")).toMatchObject({ total: 0, partial: true });
    // `ro*` reads `text_prefix_idx` alone, which holds every row: whole.
    const prefix = await answer("ro*");
    expect(prefix.hits.map((h) => h.session.session_id).sort()).toEqual(["s2", "s3"]);
    expect(prefix.partial).toBeUndefined();
  });

  it("keeps each index's rows nested when LanceDB skips one, so a filtered index-only search hides no indexed session", async () => {
    const signal = new AbortController().signal;
    // `tail()` compares how many rows are outside each index, since LanceDB does not say which
    // fragments an index holds. That is enough only while the indexes are nested, which this
    // writer's optimizes keep them. Here `text_idx` is skipped and falls behind every other
    // index, then more rows arrive outside all of them.
    const gen = await indexedWithUnindexed(2);
    breakTextIndex(gen, "covering");
    const { worker } = await reopened();
    await worker.compact?.(signal);
    await commit(worker, [replace(4, ["row 4"]), replace(5, ["row 5"])]);
    expect(await unindexedEvents(gen)).toBe(4);
    const said: string[] = [];
    const reader = await open({
      readOnly: true,
      scanRows: 1,
      log: { info: (l) => said.push(l), warn: (l) => said.push(l), error: () => {} },
    });
    const own = { ...LOCAL_VIEWER, everything: false, own: ["alice"], ownOnly: true };
    // Past scanRows with no scalar index behind, so each of these reads the index alone.
    const indexed = (q: string, viewer: BackendQuery["viewer"]) => sorted(reader, q, { viewer });
    // Every session is alice's. Her filter reads `owner_idx`, and an index-only search skips
    // the fragments outside it: it must hide none that the full-text index holds.
    expect(await indexed("seed", LOCAL_VIEWER)).toEqual(["s1"]);
    expect(await indexed("seed", own)).toEqual(["s1"]);
    expect(await indexed("row", own)).toEqual(await indexed("row", LOCAL_VIEWER));
    expect(await indexed("ro*", LOCAL_VIEWER)).toEqual(["s2", "s3"]);
    expect(await indexed("ro*", own)).toEqual(["s2", "s3"]);
    expect(said).toEqual([
      `search.lance scan skipped generation=${gen} unindexed_rows=4 scan_rows=1`,
    ]);
  });

  it("stops rechecking once an optimize leaves as many rows as it started with", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize("every");
    try {
      // The first optimize left the race's row. The recheck's optimize indexed it, and a second
      // writer's commit under it left another: no headway.
      for (let i = 0; i < 2; i++) await race.worker.compact?.(signal);
      expect(race.optimized()).toBe(2);
      expect(race.logs.warn.filter((l) => l.includes("compact left_unindexed "))).toHaveLength(2);
      for (let i = 0; i < 3; i++) await race.worker.compact?.(signal);
      expect(race.optimized()).toBe(2);
      expect(await race.unindexed()).toBe(1);

      // The hourly pass still comes due. Once the second writer stops, the next one indexes it.
      clock += 60 * 60_000;
      await race.worker.maintain(signal);
      expect(race.optimized()).toBe(3);
      expect(await race.unindexed()).toBe(1);
      race.stopRacing();
      clock += 60 * 60_000;
      await race.worker.maintain(signal);
      expect(race.optimized()).toBe(4);
      expect(await race.unindexed()).toBe(0);

      // Settled: a later hour with nothing committed compacts nothing.
      clock += 60 * 60_000;
      await race.worker.maintain(signal);
      expect(race.optimized()).toBe(4);
    } finally {
      race.close();
    }
  });

  it("rechecks on the next pass when reading what an optimize left fails", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize("every");
    const db = await connect(join(uri, race.gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.indexStats;
    let failed = false;
    const spy = vi.spyOn(proto, "indexStats").mockImplementation(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      // The read of what the second optimize of `events` left.
      if (!failed && race.optimized() === 2) {
        failed = true;
        throw new Error("transient stats failure");
      }
      return original.apply(this, args);
    });
    try {
      await race.worker.compact?.(signal);
      expect(await race.unindexed()).toBe(1);
      // The recheck's optimize, raced again, then a failed read of what it left.
      await expect(race.worker.compact?.(signal)).resolves.toBeUndefined();
      expect(failed).toBe(true);
      expect(race.logs.warn.at(-1)).toContain(
        `search.lance compact stats_failed generation=${race.gen} error=transient stats failure`,
      );
      expect(await race.unindexed()).toBe(1);
      // The next pass reads the index again, and indexes the row.
      race.stopRacing();
      await race.worker.compact?.(signal);
      expect(race.optimized()).toBe(3);
      expect(await race.unindexed()).toBe(0);
    } finally {
      spy.mockRestore();
      events.close();
      db.close();
      race.close();
    }
  });

  it("looks again on the next pass when meta fails to record a raced optimize", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize();
    const worker = race.worker as unknown as {
      setMeta(values: Record<string, string>): Promise<void>;
    };
    const setMeta = vi.spyOn(worker, "setMeta").mockRejectedValueOnce(new Error("meta down"));
    try {
      await expect(race.worker.compact?.(signal)).rejects.toThrow("meta down");
      expect(await race.unindexed()).toBe(1);
      await race.worker.compact?.(signal);
      expect(await race.unindexed()).toBe(0);
      expect(race.logs.info.at(-1)).toMatch(/trigger=rows scope=events .* unindexed_rows=1 /);
      expect(await race.recorded()).toBe(await race.current());
    } finally {
      setMeta.mockRestore();
      race.close();
    }
  });

  it("looks again after the retry's wait when reloading the table after an optimize fails", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize();
    const db = await connect(join(uri, race.gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const original = proto.checkoutLatest;
    let fail = true;
    const spy = vi.spyOn(proto, "checkoutLatest").mockImplementation(async function (this: {
      name?: string;
    }) {
      // The reload just after the worker counted the rows its optimize left.
      if (fail && this.name === "events" && race.logs.warn.length > 0) {
        fail = false;
        throw new Error("one reload failure");
      }
      return original.call(this);
    });
    try {
      await expect(race.worker.compact?.(signal)).rejects.toThrow("one reload failure");
      expect(await race.unindexed()).toBe(1);
      // An optimize that threw waits a minute for its retry, not for the next pass.
      await race.worker.compact?.(signal);
      expect(await race.unindexed()).toBe(1);
      clock += 60_000;
      // One row, under optimizeRows (2): only the recheck brings it in.
      await race.worker.compact?.(signal);
      expect(await race.unindexed()).toBe(0);
      expect(race.logs.info.at(-1)).toMatch(/trigger=rows scope=events .* unindexed_rows=1 /);
      expect(await race.recorded()).toBe(await race.current());
    } finally {
      spy.mockRestore();
      events.close();
      db.close();
      race.close();
    }
  });

  it("looks again on the next pass when meta fails and its baseline has no events entry", async () => {
    const signal = new AbortController().signal;
    const race = await racedOptimize();
    const worker = race.worker as unknown as {
      setMeta(values: Record<string, string>): Promise<void>;
    };
    const original = (await race.meta("optimized_versions")) as string;
    const baseline = original
      .split(",")
      .filter((v) => !v.startsWith("events:"))
      .join(",");
    await worker.setMeta({ [`${race.gen}.optimized_versions`]: baseline });
    const setMeta = vi.spyOn(worker, "setMeta").mockRejectedValueOnce(new Error("meta down"));
    try {
      await expect(race.worker.compact?.(signal)).rejects.toThrow("meta down");
      expect(await race.unindexed()).toBe(1);
      await race.worker.compact?.(signal);
      expect(await race.unindexed()).toBe(0);
      expect(race.logs.info.at(-1)).toMatch(/trigger=rows scope=events .* unindexed_rows=1 /);
      expect(await race.recorded()).toBe(await race.current());
    } finally {
      setMeta.mockRestore();
      race.close();
    }
  });

  /** Rewrites the newest manifest of `gen`'s `events` so that LanceDB 0.41.0 (Lance 14.0.2) no
   * longer updates `text_idx`, as a newer seshi's index can leave it during a rolling deploy or
   * after a rollback. `unsupported` gives the index a format version Lance does not support, and
   * Lance then leaves it out of `indexStats` and every search. `covering` declares a covering
   * field no index builder writes yet, and Lance then skips it in `optimize()` while it still
   * updates the other indexes and writes a version. No second writer is involved either way. */
  function breakTextIndex(gen: string, how: "unsupported" | "covering", name = "text_idx") {
    const varint = (bytes: Buffer, start: number): [number, number] => {
      let value = 0;
      let shift = 0;
      let pos = start;
      while (bytes[pos] >= 128) {
        value += (bytes[pos++] - 128) * 2 ** shift;
        shift += 7;
      }
      return [value + bytes[pos++] * 2 ** shift, pos];
    };
    /** The protobuf fields between `start` and `end`, with where each value starts and ends. */
    const fields = (bytes: Buffer, start: number, end: number) => {
      const out: { tag: number; value: number; start: number; end: number }[] = [];
      for (let pos = start; pos < end; ) {
        const [key, at] = varint(bytes, pos);
        const wire = key % 8;
        if (wire === 0 || wire === 2) {
          const [value, next] = varint(bytes, at);
          pos = wire === 2 ? next + value : next;
          out.push({ tag: Math.floor(key / 8), value, start: wire === 2 ? next : at, end: pos });
        } else if (wire === 1 || wire === 5) {
          pos = at + (wire === 1 ? 8 : 4);
        } else {
          throw new Error(`unexpected protobuf wire type ${wire}`);
        }
      }
      return out;
    };
    const encode = (value: number): Buffer => {
      const out: number[] = [];
      for (; value >= 128; value = Math.floor(value / 128)) out.push((value % 128) + 128);
      out.push(value);
      return Buffer.from(out);
    };
    const sized = (bytes: Buffer): Buffer => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(bytes.length);
      return Buffer.concat([length, bytes]);
    };
    const dir = join(uri, gen, "events.lance", "_versions");
    const newest = readdirSync(dir)
      .filter((f) => f.endsWith(".manifest"))
      .map((f) => {
        const path = join(dir, f);
        const bytes = readFileSync(path);
        const manifest = Number(bytes.readBigUInt64LE(bytes.length - 16));
        const top = fields(bytes, manifest + 4, manifest + 4 + bytes.readUInt32LE(manifest));
        return { path, bytes, manifest, top, version: top.find((f) => f.tag === 3)?.value ?? 0 };
      })
      .sort((a, b) => b.version - a.version)[0];
    if (newest === undefined) throw new Error("no manifest");
    const { path, bytes, manifest, top } = newest;
    const index = top.find((f) => f.tag === 6)?.value;
    if (index === undefined) throw new Error("no index section");
    const entries = fields(bytes, index + 4, index + 4 + bytes.readUInt32LE(index));
    const text = entries.find((entry) =>
      fields(bytes, entry.start, entry.end).some(
        (f) => f.tag === 3 && bytes.toString("utf8", f.start, f.end) === name,
      ),
    );
    if (text === undefined) throw new Error(`no ${name}`);
    if (how === "unsupported") {
      const format = fields(bytes, text.start, text.end).find((f) => f.tag === 7);
      if (format === undefined || format.end - format.start !== 1) {
        throw new Error("unexpected index version field");
      }
      bytes[format.start] = 99;
      writeFileSync(path, bytes);
      return;
    }
    // Field 0 as one of the index's fields and as a covering field, in a new index section
    // written after the old one, then the manifest pointing at it.
    const covered = Buffer.concat([
      bytes.subarray(text.start, text.end),
      Buffer.from([0x10, 0, 0x58, 0]),
    ]);
    const section = sized(
      Buffer.concat(
        entries.map((entry) => {
          const payload = entry === text ? covered : bytes.subarray(entry.start, entry.end);
          return Buffer.concat([Buffer.from([0x0a]), encode(payload.length), payload]);
        }),
      ),
    );
    const pointer = top.find((f) => f.tag === 6);
    if (pointer === undefined) throw new Error("no index pointer");
    const at = bytes.length - 16;
    const body = sized(
      Buffer.concat([
        bytes.subarray(manifest + 4, pointer.start),
        encode(at),
        bytes.subarray(pointer.end, at),
      ]),
    );
    const footer = Buffer.from(bytes.subarray(at));
    footer.writeBigUInt64LE(BigInt(at + section.length));
    writeFileSync(path, Buffer.concat([bytes.subarray(0, at), section, body, footer]));
  }

  /** A worker with a live, indexed generation, `rows` more sessions committed after its full-text
   * index was built, and every handle closed, so `breakTextIndex` can rewrite the manifest. */
  async function indexedWithUnindexed(rows: number) {
    const first = await open();
    await commit(first, [replace(1, ["seed"])]);
    await pass(first);
    await first.maintain(new AbortController().signal);
    for (let i = 0; i < rows; i++) await commit(first, [replace(2 + i, [`row ${i}`])]);
    const gen = await first.generation();
    for (const index of opened.splice(0)) await index.close();
    return gen;
  }

  /** A spy on every table's `optimize()`, which still runs it, and how many were of `events`. */
  async function optimizes(gen: string) {
    const db = await connect(join(uri, gen));
    const table = await db.openTable("events");
    const spy = vi.spyOn(Object.getPrototypeOf(table), "optimize");
    table.close();
    db.close();
    return {
      events: () =>
        spy.mock.contexts.filter((t) => (t as { name?: string }).name === "events").length,
      /** The name of each table optimized, in order. */
      all: () => spy.mock.contexts.map((t) => (t as { name?: string }).name),
      restore: () => spy.mockRestore(),
    };
  }

  async function reopened() {
    const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const worker = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 100,
      optimizeRows: 2,
      log: {
        info: (l) => logs.info.push(l),
        warn: (l) => logs.warn.push(l),
        error: (l) => logs.error.push(l),
      },
    });
    return { worker, logs };
  }

  it("reports rows LanceDB left out of the full-text index with no second writer, though the version moved", async () => {
    const signal = new AbortController().signal;
    const gen = await indexedWithUnindexed(2);
    breakTextIndex(gen, "covering");
    const { worker, logs } = await reopened();
    const spy = await optimizes(gen);
    try {
      await worker.compact?.(signal);
      expect(logs.info.at(-1)).toContain("trigger=rows scope=events");
      expect(await unindexedEvents(gen)).toBe(2);
      // Lance updated the other indexes and wrote a version, with no other writer in sight: no
      // claim of one.
      expect(logs.warn).toHaveLength(1);
      expect(logs.warn[0]).not.toContain("compact raced");
      const [, before, after] =
        /^search\.lance compact left_unindexed generation=\S+ table=events unindexed_rows=2 version_before=(\d+) version_after=(\d+)$/.exec(
          logs.warn[0] as string,
        ) ?? [];
      expect(Number(after)).toBeGreaterThan(Number(before));

      // No headway, so no recheck: idle passes leave it, and each hour optimizes it once.
      for (let i = 0; i < 6; i++) await worker.compact?.(signal);
      expect(spy.events()).toBe(1);
      for (let hour = 1; hour <= 2; hour++) {
        clock += 60 * 60_000;
        for (let i = 0; i < 3; i++) await worker.compact?.(signal);
        expect(spy.events()).toBe(1 + hour);
      }
      expect(logs.info.filter((l) => l.includes("trigger=time scope=all"))).toHaveLength(2);
      expect(logs.error).toEqual([]);
    } finally {
      spy.restore();
    }
  });

  it("optimizes a skipped index no more on small commits than the commits trigger asks", async () => {
    const signal = new AbortController().signal;
    const gen = await indexedWithUnindexed(4);
    breakTextIndex(gen, "covering");
    const logs = { info: [] as string[], warn: [] as string[] };
    const worker = await open({
      optimizeEvery: 60 * 60_000,
      optimizeCommits: 8,
      optimizeRows: 10_000,
      log: { info: (l) => logs.info.push(l), warn: (l) => logs.warn.push(l), error: () => {} },
    });
    const spy = await optimizes(gen);
    try {
      for (let i = 0; i < 4; i++) await worker.compact?.(signal);
      const settled = spy.events();
      // `events` is recorded at the version that optimize wrote, so a single-row commit is one
      // or two versions past it, not a commits trigger.
      const counts: number[] = [];
      for (let i = 0; i < 3; i++) {
        await commit(worker, [replace(20 + i, ["new row"])]);
        await worker.compact?.(signal);
        counts.push(spy.events());
      }
      expect(counts).toEqual([settled, settled, settled]);
      // The one optimize: by commits, which left the rows LanceDB skipped, with no recheck.
      expect(settled).toBe(1);
      expect(logs.info).toEqual([expect.stringContaining("trigger=commits scope=changed")]);
    } finally {
      spy.restore();
    }
  });

  it("tries rows a skipped index left each hour, though meta had no baseline for events", async () => {
    const signal = new AbortController().signal;
    const gen = await indexedWithUnindexed(1);
    breakTextIndex(gen, "covering");
    // LanceDB, skipping the index, has nothing else to do here and writes no version.
    const db = await connect(join(uri, gen));
    const table = await db.openTable("events");
    try {
      await table.optimize({ cleanupOlderThan: new Date(0) });
    } finally {
      table.close();
      db.close();
    }
    const { worker, logs } = await reopened();
    const internal = worker as unknown as {
      meta(fresh: boolean): Promise<Map<string, string>>;
      setMeta(values: Record<string, string>): Promise<void>;
    };
    const key = `${gen}.optimized_versions`;
    const original = (await internal.meta(true)).get(key) as string;
    await internal.setMeta({
      [key]: original
        .split(",")
        .filter((v) => !v.startsWith("events:"))
        .join(","),
    });
    const spy = await optimizes(gen);
    try {
      clock += 60 * 60_000;
      await worker.compact?.(signal);
      expect(spy.events()).toBe(1);
      expect(logs.warn.at(-1)).toMatch(/unindexed_rows=1 version_before=(\d+) version_after=\1$/);
      // `meta` now records `events` at that version. The row is still outside the index, so
      // the hourly read finds it each hour, and nothing in between.
      await worker.compact?.(signal);
      expect(spy.events()).toBe(1);
      for (let hour = 1; hour <= 3; hour++) {
        clock += 60 * 60_000;
        await worker.compact?.(signal);
        await worker.compact?.(signal);
        expect(spy.events()).toBe(1 + hour);
      }
      expect(await unindexedEvents(gen)).toBe(1);
    } finally {
      spy.restore();
    }
  });

  it("reports a full-text index LanceDB cannot read once, however many optimizes follow", async () => {
    const signal = new AbortController().signal;
    const gen = await indexedWithUnindexed(1);
    breakTextIndex(gen, "unsupported");
    const { worker, logs } = await reopened();
    const spy = await optimizes(gen);
    try {
      clock += 60 * 60_000;
      await worker.compact?.(signal);
      expect(logs.info.some((l) => l.includes("trigger=time scope=all"))).toBe(true);
      expect(await unindexedEvents(gen)).toBeUndefined();
      expect(logs.warn).toHaveLength(1);
      expect(logs.warn[0]).toMatch(
        new RegExp(
          `^search\\.lance compact index_unavailable generation=${gen} table=events index=text_idx version_before=\\d+ version_after=\\d+$`,
        ),
      );

      // Not a recheck: idle passes, and the next hour with nothing committed, leave it.
      const optimized = spy.events();
      for (let i = 0; i < 3; i++) await worker.compact?.(signal);
      clock += 60 * 60_000;
      await worker.compact?.(signal);
      expect(spy.events()).toBe(optimized);
      // An hour with a commit optimizes `events` again, and says nothing new.
      await commit(worker, [replace(3, ["later"])]);
      clock += 60 * 60_000;
      await worker.compact?.(signal);
      expect(spy.events()).toBe(optimized + 1);
      expect(logs.warn).toHaveLength(1);
      expect(logs.error).toEqual([]);
    } finally {
      spy.restore();
    }
  });

  /** A new worker over a generation with one row a race left outside the full-text index, and
   * every table at its baseline: the recheck that would find it was lost with the old worker. */
  async function restartedWithDebt() {
    const race = await racedOptimize();
    try {
      clock += 60 * 60_000;
      await race.worker.maintain(new AbortController().signal);
      expect(await race.unindexed()).toBe(1);
    } finally {
      race.close();
    }
    for (const index of opened.splice(0)) await index.close();
    const fresh = await reopened();
    await fresh.worker.compact?.(new AbortController().signal);
    expect(await unindexedEvents(race.gen)).toBe(1);
    return { ...fresh, gen: race.gen };
  }

  /** Makes every `optimize()` of `sessions` throw, and counts them. */
  async function failingSessions(gen: string) {
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const optimize = proto.optimize;
    let tried = 0;
    const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: { name?: string },
      options,
    ) {
      if (this.name === "sessions") {
        tried += 1;
        throw new Error("sessions failure");
      }
      return optimize.call(this, options);
    });
    events.close();
    db.close();
    return { tried: () => tried, restore: () => spy.mockRestore() };
  }

  it.each(["error", "abort"] as const)(
    "keeps the hourly read due when the compaction it called for stops on an %s",
    async (mode) => {
      const { worker, gen, logs } = await restartedWithDebt();
      const stop = new AbortController();
      const db = await connect(join(uri, gen));
      const events = await db.openTable("events");
      const proto = Object.getPrototypeOf(events);
      const optimize = proto.optimize;
      const indexStats = proto.indexStats;
      let failed = false;
      const spy =
        mode === "error"
          ? vi.spyOn(proto, "optimize").mockImplementation(async function (
              this: { name?: string },
              options,
            ) {
              if (!failed && this.name === "events") {
                failed = true;
                throw new Error("transient optimize failure");
              }
              return optimize.call(this, options);
            })
          : vi.spyOn(proto, "indexStats").mockImplementation(async function (
              this: { name?: string },
              name,
            ) {
              // The hourly read finds the row, and the pass is stopped before it compacts.
              const result = await indexStats.call(this, name);
              if (!failed && this.name === "events") {
                failed = true;
                stop.abort();
              }
              return result;
            });
      try {
        clock += 60 * 60_000;
        if (mode === "error") {
          await expect(worker.compact?.(stop.signal)).rejects.toThrow("transient optimize failure");
        } else {
          await worker.compact?.(stop.signal);
          expect(logs.warn.some((l) => l.includes("aborted=true"))).toBe(true);
        }
        expect(await unindexedEvents(gen)).toBe(1);
        // The next pass reads the index again and compacts, not an hour later. After an error it
        // leaves out `events`, whose retry waits a minute.
        clock += 1;
        await worker.compact?.(new AbortController().signal);
        expect(await unindexedEvents(gen)).toBe(mode === "error" ? 1 : 0);
        expect(logs.info.filter((l) => l.includes("trigger=time scope=all"))).toEqual([
          expect.stringMatching(
            mode === "error"
              ? /versions_advanced=0 unindexed_rows=1 .* deferred=events$/
              : /versions_advanced=0 unindexed_rows=1 .* aborted=false$/,
          ),
        ]);
        if (mode === "error") {
          // One row, which a search scans: the retry runs for the compaction `events` is owed.
          clock += 60_000;
          await worker.compact?.(new AbortController().signal);
          expect(await unindexedEvents(gen)).toBe(0);
        }
      } finally {
        spy.mockRestore();
        events.close();
        db.close();
      }
    },
  );

  it("tries the hourly compaction it called for once an interval while another table keeps throwing", async () => {
    // LanceDB leaves the two rows out of `text_idx`, so the hourly read finds them every time.
    const gen = await indexedWithUnindexed(2);
    breakTextIndex(gen, "covering");
    const first = await reopened();
    const signal = new AbortController().signal;
    clock += 60 * 60_000;
    await first.worker.compact?.(signal);
    const { worker, tried, restore } = { ...first, ...(await failingSessions(gen)) };
    try {
      clock += 60 * 60_000;
      const seen: number[] = [];
      for (let i = 0; i < 4; i++) {
        await worker.compact?.(signal).catch(() => {});
        seen.push(tried());
        clock += 1_000;
      }
      // One failure retries on the next pass, then the hourly read waits an interval.
      expect(seen).toEqual([1, 2, 2, 2]);
      clock += 60 * 60_000;
      await worker.compact?.(signal).catch(() => {});
      expect(tried()).toBe(3);
    } finally {
      restore();
    }
  });

  it("backs off events in the hourly compaction it called for while its optimize keeps throwing", async () => {
    const { worker, gen } = await restartedWithDebt();
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const optimize = proto.optimize;
    let attempts = 0;
    let failing = true;
    const spy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: { name?: string },
      options,
    ) {
      if (this.name === "events") {
        attempts += 1;
        if (failing) throw new Error("persistent optimize failure");
      }
      return optimize.call(this, options);
    });
    const run = async () => {
      try {
        await worker.compact?.(new AbortController().signal);
      } catch {
        // The failure is logged and rethrown; the job retries the pass.
      }
    };
    try {
      clock += 60 * 60_000;
      const seen: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        await run();
        seen.push(attempts);
        clock += 15_000;
      }
      // The next pass compacts the other tables, and the retry comes a minute after the failure.
      expect(seen).toEqual([1, 1, 1, 1, 2]);
      clock += 60 * 60_000;
      await run();
      expect(attempts).toBe(3);
      failing = false;
      clock += 60 * 60_000;
      await run();
      expect(attempts).toBe(4);
      expect(await unindexedEvents(gen)).toBe(0);
    } finally {
      spy.mockRestore();
      events.close();
      db.close();
    }
  });

  it("reads only the full-text index of events on an hourly pass that finds every row in it", async () => {
    const signal = new AbortController().signal;
    const worker = await open({ optimizeEvery: 60 * 60_000 });
    await commit(worker, [replace(1, ["seed"])]);
    await pass(worker);
    await worker.maintain(signal);
    const gen = await worker.generation();
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const version = vi.spyOn(proto, "version");
    const stats = vi.spyOn(proto, "indexStats");
    const names = (spy: typeof version | typeof stats) =>
      spy.mock.contexts.map((ctx) => (ctx as { name: string }).name);
    try {
      clock += 60 * 60_000;
      await worker.compact?.(signal);
      expect({ version: names(version), stats: names(stats) }).toEqual({
        version: [],
        stats: ["events"],
      });
      // Read once an hour: the next pass reads nothing.
      await worker.compact?.(signal);
      expect(version).not.toHaveBeenCalled();
      expect(stats).toHaveBeenCalledTimes(1);
    } finally {
      version.mockRestore();
      stats.mockRestore();
      events.close();
      db.close();
    }
  });

  it("optimizes at most once more for rows it could not count after an optimize", async () => {
    const gen = await indexedWithUnindexed(2);
    breakTextIndex(gen, "covering");
    const { worker, logs } = await reopened();
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const proto = Object.getPrototypeOf(events);
    const indexStats = proto.indexStats;
    const optimize = proto.optimize;
    const optimized = new WeakSet<object>();
    const optSpy = vi.spyOn(proto, "optimize").mockImplementation(async function (
      this: { name?: string },
      options,
    ) {
      const result = await optimize.call(this, options);
      if (this.name === "events") optimized.add(this);
      return result;
    });
    // Every read after an optimize fails, on the handle that optimized; the others succeed.
    const statsSpy = vi.spyOn(proto, "indexStats").mockImplementation(async function (
      this: object,
      name,
    ) {
      if (optimized.has(this)) throw new Error("post-optimize stats unavailable");
      return indexStats.call(this, name);
    });
    const count = () =>
      optSpy.mock.contexts.filter((ctx) => (ctx as { name?: string }).name === "events").length;
    try {
      const signal = new AbortController().signal;
      const counts: number[] = [];
      for (let i = 0; i < 5; i++) {
        await worker.compact?.(signal);
        counts.push(count());
      }
      // The `rows` trigger, then the one recheck its unknown result allows. The second unknown
      // result leaves the rows to the hourly pass.
      expect(counts).toEqual([1, 2, 2, 2, 2]);
      expect(logs.warn.filter((l) => l.includes("compact stats_failed"))).toHaveLength(2);
      clock += 60 * 60_000;
      await worker.compact?.(signal);
      await worker.compact?.(signal);
      expect(count()).toBe(3);
      expect(logs.error).toEqual([]);
    } finally {
      optSpy.mockRestore();
      statsSpy.mockRestore();
      events.close();
      db.close();
    }
  });

  it("runs the hourly compaction once an hour while the hourly read keeps failing", async () => {
    const { worker, gen, logs } = await restartedWithDebt();
    const db = await connect(join(uri, gen));
    const events = await db.openTable("events");
    const stats = vi
      .spyOn(Object.getPrototypeOf(events), "indexStats")
      .mockRejectedValue(new Error("stats unavailable"));
    const signal = new AbortController().signal;
    const scheduled = () => logs.info.filter((l) => l.includes("trigger=time scope=all"));
    try {
      for (let hour = 1; hour <= 3; hour++) {
        clock += 60 * 60_000;
        for (let i = 0; i < 3; i++) await expect(worker.compact?.(signal)).resolves.toBeUndefined();
        expect(scheduled()).toHaveLength(hour);
      }
      expect(logs.warn.filter((l) => l.includes("compact stats_failed")).length).toBeGreaterThan(0);
      expect(logs.error).toEqual([]);
      stats.mockRestore();
      expect(await unindexedEvents(gen)).toBe(0);
    } finally {
      stats.mockRestore();
      events.close();
      db.close();
    }
  });

  it("is ready once the live generation caught up and its tables can be read", async () => {
    const index = await open();
    expect(await index.ready?.()).toBe(false);
    await commit(index, [replace(1, ["seed"])]);
    await pass(index);
    expect(await index.ready?.()).toBe(true);
    const gen = await index.generation();
    rmSync(join(uri, gen, "events.lance"), { recursive: true, force: true });
    // The instance that had its tables open notices too, as does one opened since.
    await expect(index.ready?.()).rejects.toBeInstanceOf(IndexUnavailable);
    const reader = await open({ readOnly: true });
    await expect(reader.ready?.()).rejects.toBeInstanceOf(IndexUnavailable);
  });

  it("answers IndexUnavailable when its storage cannot be read", async () => {
    const index = await open();
    await commit(index, [replace(1, ["vanishing"])]);
    await pass(index);
    rmSync(uri, { recursive: true, force: true });
    const reader = await open({ readOnly: true });
    await expect(names(index, "vanishing")).rejects.toBeInstanceOf(IndexUnavailable);
    expect((await reader.state()).ready_at).toBeUndefined();
  });

  it("omits text_prefix_idx when prefix is false, preserves scrub, and rejects word* queries", async () => {
    const signal = new AbortController().signal;
    const index = await open({
      prefix: false,
      indexCache: 16 * 1024 ** 2,
      metadataCache: 4 * 1024 ** 2,
    });
    // Even on an empty index, positive prefix queries are refused as 400 bad_query.
    await expect(names(index, "dep*")).rejects.toBeInstanceOf(SearchQueryError);

    await commit(index, [
      replace(1, ["deploy pipeline started"]),
      replace(2, ["deploy finished cleanly"]),
    ]);
    await pass(index);

    const gen = await index.generation();
    const checkIndices = async (tableName: string) => {
      const db = await connect(join(uri, gen));
      const tbl = await db.openTable(tableName);
      try {
        const names = (await tbl.listIndices()).map((i) => i.name);
        const rows = await tbl.query().select(["text_prefix"]).toArray();
        return { names, prefixes: rows.map((r) => r.text_prefix) };
      } finally {
        tbl.close();
        db.close();
      }
    };
    const beforeScrub = await checkIndices("events");
    expect(beforeScrub.names).toContain("text_idx");
    expect(beforeScrub.names).not.toContain("text_prefix_idx");
    expect(beforeScrub.prefixes).toEqual(["", ""]);

    // Ordinary words, phrases, and negated prefixes (which filter `text` in JS) all work.
    expect((await names(index, "deploy")).sort()).toEqual(["s1", "s2"]);
    expect(await names(index, '"deploy pipeline"')).toEqual(["s1"]);
    expect(await names(index, "deploy -pipe*")).toEqual(["s2"]);
    await expect(names(index, "dep*")).rejects.toBeInstanceOf(SearchQueryError);
    await expect(names(index, '"deploy pip"*')).rejects.toBeInstanceOf(SearchQueryError);

    // A reader configured with prefix: true still rejects word* with SearchQueryError (not 503)
    // when the live generation was built with prefix: false.
    const defaultReader = await open({ readOnly: true, prefix: true });
    await expect(names(defaultReader, "dep*")).rejects.toBeInstanceOf(SearchQueryError);

    // Scrub preserves the no-prefix index set.
    await index.scrub(signal);
    const scrubbedName = readdirSync(join(uri, gen))
      .map((f) => f.replace(/\.lance$/, ""))
      .filter((f) => f.startsWith("events_"))
      .sort()
      .at(-1) as string;
    const afterScrub = await checkIndices(scrubbedName);
    expect(afterScrub.names).toContain("text_idx");
    expect(afterScrub.names).not.toContain("text_prefix_idx");
    expect((await names(index, "deploy")).sort()).toEqual(["s1", "s2"]);
  });

  it("rebuilds side-by-side when prefix toggles, without rebuilding legacy default generations", async () => {
    const first = await open();
    await commit(first, [replace(1, ["deployable"])]);
    await pass(first);
    const g1 = await first.generation();
    expect(await names(first, "dep*")).toEqual(["s1"]);

    // Reopening with default prefix: true does not trigger a rebuild.
    const same = await open({ prefix: true });
    expect(await same.generation()).toBe(g1);
    expect((await same.state()).building).toBeUndefined();

    // Toggling prefix: false starts a side-by-side rebuild while keeping g1 live.
    const toggled = await open({ prefix: false });
    const g2 = await toggled.generation();
    expect(g2).not.toBe(g1);
    expect((await toggled.state()).generation).toBe(g1);
    expect((await toggled.state()).building?.generation).toBe(g2);
    // Live generation still serves ordinary queries during rebuild.
    expect(await names(toggled, "deployable")).toEqual(["s1"]);
  });

  it("keeps the live generation's prefix index when a prefix-off worker scrubs it mid-rebuild", async () => {
    const signal = new AbortController().signal;
    const first = await open();
    await commit(first, [replace(1, ["deployable"])]);
    await pass(first);
    const g1 = await first.generation();

    // A worker opened with prefix: false builds g2 beside g1, and scrubs both before g2 is live.
    const toggled = await open({ prefix: false });
    const g2 = await toggled.generation();
    expect(g2).not.toBe(g1);
    await toggled.scrub(signal);

    const scrubbed = readdirSync(join(uri, g1))
      .map((f) => f.replace(/\.lance$/, ""))
      .filter((f) => f.startsWith("events_"))
      .sort()
      .at(-1) as string;
    const db = await connect(join(uri, g1));
    const tbl = await db.openTable(scrubbed);
    try {
      expect((await tbl.listIndices()).map((i) => i.name)).toContain("text_prefix_idx");
      const rows = await tbl.query().select(["text_prefix"]).toArray();
      expect(rows.map((r) => r.text_prefix)).toEqual([prefixesOf("deployable")]);
    } finally {
      tbl.close();
      db.close();
    }
    // A reader built for g1 still answers `word*` from its index.
    const reader = await open({ readOnly: true });
    expect(await names(reader, "dep*")).toEqual(["s1"]);
  });

  it("uses incremental compactionOptions for rows/commits triggers and full options for scheduled time triggers", async () => {
    const signal = new AbortController().signal;
    const { index, gen } = await caughtUp({
      optimizeEvery: 60 * 60_000,
      optimizeRows: 2,
      optimizeCommits: 5,
    });
    const db = await connect(join(uri, gen));
    const tbl = await db.openTable("events");
    const spy = vi.spyOn(Object.getPrototypeOf(tbl), "optimize");
    tbl.close();
    db.close();
    const eventsCalls = () =>
      spy.mock.calls
        .map((args, i) => ({
          name: (spy.mock.contexts[i] as { name?: string }).name,
          opts: args[0] as {
            compactionOptions?: { maxSourceRows?: number; targetRowsPerFragment?: number };
          },
        }))
        .filter((c) => c.name === "events");

    try {
      // Rows trigger -> incremental (maxSourceRows: 50_000).
      await commit(index, [replace(2, ["row trigger one"]), replace(3, ["row trigger two"])]);
      await index.compact?.(signal);
      expect(eventsCalls().at(-1)?.opts?.compactionOptions).toMatchObject({
        maxSourceRows: 50_000,
        targetRowsPerFragment: 250_000,
      });

      // Scheduled time trigger -> full compaction (no maxSourceRows cap).
      await commit(index, [replace(4, ["time trigger"])]);
      clock += 60 * 60_000;
      await index.maintain(signal);
      const timeOpts = eventsCalls().at(-1)?.opts?.compactionOptions;
      expect(timeOpts?.targetRowsPerFragment).toBe(250_000);
      expect(timeOpts?.maxSourceRows).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("does not mark a narrow since recent query capped when totalEvents exceeds maxRecentRows", async () => {
    const index = await open({ maxRecentRows: 3 });
    const day = 86_400_000;
    const ago = (ms: number) => new Date(clock - ms).toISOString();
    await commit(index, [
      replace(1, ["recentword"], { updated_at: ago(10 * day) }),
      replace(2, ["recentword"], { updated_at: ago(5 * day) }),
      replace(3, ["recentword"], { updated_at: ago(2 * 3600_000) }),
      replace(4, ["recentword"], { updated_at: ago(3600_000) }),
    ]);
    await pass(index);
    // Narrow `since` (within the last day) returns both recent matches without capping.
    const narrow = await index.query({
      match: tree("recentword"),
      viewer: LOCAL_VIEWER,
      since: clock - 6 * 3600_000,
      sort: "recent",
      limit: 2,
      offset: 0,
      matches: 0,
    });
    expect(narrow.hits.map((h) => h.session.session_id)).toEqual(["s4", "s3"]);
    expect(narrow.total).toBe(2);
    expect(narrow.capped).toBeUndefined();
  });

  it("counts every recent match below the cap, and pages them in one order, though the index holds more rows than the cap", async () => {
    const index = await open({ maxRecentRows: 100 });
    const day = 86_400_000;
    const ago = (ms: number) => new Date(clock - ms).toISOString();
    await commit(index, [
      replace(
        1,
        Array.from({ length: 120 }, (_, i) => `filler ${i}`),
        { updated_at: ago(3600_000) },
      ),
      replace(2, ["needle"], { updated_at: ago(2 * 3600_000) }),
      replace(3, ["needle"], { updated_at: ago(2 * day) }),
      replace(4, ["needle"], { updated_at: ago(3 * day) }),
    ]);
    await pass(index);
    const page = (offset: number) =>
      index.query({
        match: tree("needle"),
        viewer: LOCAL_VIEWER,
        since: clock - 4 * day,
        sort: "recent",
        limit: 1,
        offset,
        matches: 0,
      });
    // One match in the last day fills the first page; the older two still count, so a cursor
    // follows, and the search reached no cap.
    const pages = [await page(0), await page(1), await page(2)];
    for (const p of pages) {
      expect(p.total).toBe(3);
      expect(p.capped).toBeUndefined();
    }
    expect(pages.map((p) => p.hits.map((h) => h.session.session_id))).toEqual([
      ["s2"],
      ["s3"],
      ["s4"],
    ]);
  });

  describe("meta's versions", () => {
    const signal = new AbortController().signal;
    const IDLE = 15_000;

    /** `meta` as another process sees it: its current version, and how many it keeps. */
    async function metaTable() {
      const root = await connect(uri);
      const table = await root.openTable("meta");
      return {
        table,
        version: async () => {
          await table.checkoutLatest();
          return table.version();
        },
        kept: async () => (await table.listVersions()).length,
        close: () => {
          table.close();
          root.close();
        },
      };
    }

    it("writes nothing to meta on a pass that committed nothing, until five minutes have passed", async () => {
      const index = await open({ optimizeEvery: 24 * 60 * 60_000 });
      await commit(index, [replace(1, ["seed"])]);
      expect(await pass(index)).toBe(true);
      await index.maintain(signal);
      const meta = await metaTable();
      const counts = vi.spyOn(Object.getPrototypeOf(meta.table), "countRows");
      try {
        // The compaction moved the tables' versions, and another worker's commit could have
        // landed in it: the next pass counts again.
        clock += IDLE;
        counts.mockClear();
        expect(await pass(index)).toBe(true);
        expect(counts).toHaveBeenCalled();
        const version = await meta.version();
        const first = await index.state();
        expect(first.sessions).toBe(1);

        // An idle pass: still caught up, and neither `meta` nor the tables' counts are touched.
        clock += IDLE;
        counts.mockClear();
        expect(await pass(index)).toBe(true);
        expect(counts).not.toHaveBeenCalled();
        expect(await meta.version()).toBe(version);
        expect((await index.state()).caught_up_at).toBe(first.caught_up_at);

        // A pass after a commit writes the new counts and its end at once.
        await commit(index, [replace(2, ["more"])]);
        clock += IDLE;
        expect(await pass(index)).toBe(true);
        const second = await index.state();
        expect(second.sessions).toBe(2);
        expect(second.caught_up_at).toBe(new Date(clock).toISOString());
        const committed = await meta.version();
        expect(committed).toBe(version + 1);

        // Idle again: `caught_up_at` moves once five minutes have passed since the last write.
        clock += 4 * 60_000;
        await pass(index);
        expect(await meta.version()).toBe(committed);
        clock += 60_000;
        await pass(index);
        expect(await meta.version()).toBe(committed + 1);
        expect((await index.state()).caught_up_at).toBe(new Date(clock).toISOString());
      } finally {
        counts.mockRestore();
        meta.close();
      }
    });

    const at = (ms: number) => new Date(ms).toISOString();
    /** Commit one entry of `owner`'s feed, stamped `stamp`, to the copy. */
    async function commitEntry(index: IndexStore, gen: string, owner: string, stamp: string) {
      await index.commit({
        generation: gen,
        owner,
        updates: [],
        removals: [],
        feed: [
          {
            name: `${changeStamp(stamp)}-${owner}.json`,
            entry: { kind: "tombstone", at: stamp } as never,
          },
        ],
        seen: [],
        cursor: undefined,
        forgetBefore: 0,
      });
    }
    /** The owners of the entries `GET /v1/changes/all` returns now. */
    const shown = async (index: IndexStore) =>
      (await index.feed(undefined, 10))?.entries.map((e) => e.owner);

    it("moves feed_through at once only while a committed entry is past it", async () => {
      const index = await open({}, { feed: true });
      const gen = await index.generation();
      await commitEntry(index, gen, "alice", at(clock - 1_000));
      await index.readThrough(gen, at(clock));
      const meta = await metaTable();
      try {
        const version = await meta.version();
        // Nothing committed past `feed_through`: an idle pass leaves it.
        clock += IDLE;
        await index.readThrough(gen, at(clock));
        expect(await meta.version()).toBe(version);
        // An entry past it is not shown until the next pass moves it.
        await commitEntry(index, gen, "bob", at(clock + 1_000));
        expect(await shown(index)).toEqual(["alice"]);
        clock += IDLE;
        await index.readThrough(gen, at(clock));
        expect(await meta.version()).toBe(version + 1);
        expect(await shown(index)).toEqual(["alice", "bob"]);
        // Idle for five minutes: it moves once.
        clock += 5 * 60_000;
        await index.readThrough(gen, at(clock));
        expect(await meta.version()).toBe(version + 2);
      } finally {
        meta.close();
      }
    });

    it("shows an entry a stopped worker committed past feed_through on a replacement's next pass", async () => {
      const outgoing = await open({}, { feed: true });
      const gen = await outgoing.generation();
      await commitEntry(outgoing, gen, "alice", at(clock - 1_000));
      await outgoing.readThrough(gen, at(clock));
      // Bob's entry is committed, and marked seen, but the worker stops before moving `through`.
      await commitEntry(outgoing, gen, "bob", at(clock + 20_000));
      const replacement = await open({}, { feed: true });
      // Its first pass moves `through`, though not yet past Bob's entry.
      clock += 15_000;
      await replacement.readThrough(gen, at(clock));
      expect(await shown(replacement)).toEqual(["alice"]);
      // The next pass moves it past, without waiting five minutes.
      clock += 15_000;
      await replacement.readThrough(gen, at(clock));
      expect(await shown(replacement)).toEqual(["alice", "bob"]);
    });

    it("shows an entry the outgoing worker committed after the replacement's first pass on the replacement's next pass", async () => {
      // Both at the default read consistency, as a server runs them.
      const outgoing = await open({ readConsistency: undefined }, { feed: true });
      const gen = await outgoing.generation();
      await commitEntry(outgoing, gen, "alice", at(clock - 1_000));
      await outgoing.readThrough(gen, at(clock));
      const replacement = await open({ readConsistency: undefined }, { feed: true });
      clock += IDLE;
      await replacement.readThrough(gen, at(clock));
      // The outgoing worker commits Bob's entry and marks it seen, then stops before it moves
      // `through`: no pass of the replacement reads the entry.
      await commitEntry(outgoing, gen, "bob", at(clock + 1_000));
      const reader = await open({ readOnly: true });
      expect(await shown(reader)).toEqual(["alice"]);
      const where = vi.spyOn(Query.prototype, "where");
      const looks = () =>
        where.mock.calls.filter(([p]) => typeof p === "string" && p.startsWith("stamp >")).length;
      try {
        clock += IDLE;
        await replacement.readThrough(gen, at(clock));
        expect(await shown(reader)).toEqual(["alice", "bob"]);
        expect(looks()).toBe(1);
        // The copy has not changed since: an idle pass does not read it again.
        clock += IDLE;
        await replacement.readThrough(gen, at(clock));
        expect(looks()).toBe(1);
      } finally {
        where.mockRestore();
      }
    });

    it("keeps meta to a few versions over hours of idle passes", async () => {
      // Two hours of passes 15 s apart wrote 480 versions of `meta` before.
      const index = await open({ optimizeEvery: 24 * 60 * 60_000 });
      await commit(index, [replace(1, ["seed"])]);
      await pass(index);
      await index.maintain(signal);
      const meta = await metaTable();
      try {
        const version = await meta.version();
        for (let n = 0; n < 480; n++) {
          clock += IDLE;
          await pass(index);
          await index.maintain(signal);
        }
        expect((await meta.version()) - version).toBeLessThanOrEqual(24);
      } finally {
        meta.close();
      }
    });

    /** A log that keeps its lines in `lines`. */
    const collect = (lines: string[]) => ({
      info: (l: string) => lines.push(l),
      warn: (l: string) => lines.push(l),
      error: (l: string) => lines.push(l),
    });
    const compactions = (lines: string[]) => lines.filter((l) => l.includes("table=meta")).length;
    async function writeMeta(index: IndexStore, count: number) {
      const internal = index as unknown as { setMeta(v: Record<string, string>): Promise<void> };
      for (let n = 0; n < count; n++) await internal.setMeta({ probe: String(n) });
    }

    it("compacts meta on its own after 100 writes, keeping the versions a reader may hold", async () => {
      // Lance prunes by when a version was committed: keep the clock at or past the real one.
      clock = Date.now();
      const logs: string[] = [];
      const index = await open({ optimizeEvery: 24 * 60 * 60_000, log: collect(logs) });
      await commit(index, [replace(1, ["seed"])]);
      await pass(index);
      await index.maintain(signal);
      const meta = await metaTable();
      try {
        // The versions made before (creating the index, the first pass) count too: compact once
        // so the count starts from that compaction.
        logs.length = 0;
        await writeMeta(index, 100);
        await index.maintain(signal);
        expect(compactions(logs)).toBe(1);

        await writeMeta(index, 99);
        await index.maintain(signal);
        expect(compactions(logs)).toBe(1);
        await writeMeta(index, 1);
        await index.maintain(signal);
        expect(compactions(logs)).toBe(2);
        // Each was committed within the grace (15 minutes): a reader may still hold it.
        expect(await meta.kept()).toBeGreaterThan(100);

        await writeMeta(index, 100);
        clock += 30 * 60_000;
        await index.maintain(signal);
        expect(compactions(logs)).toBe(3);
        // Five: the version current at the cutoff, the compaction's three (the fragment-ID
        // reservation, the fragment rewrite and the B-tree update), and the write that records
        // it.
        expect(await meta.kept()).toBeLessThanOrEqual(5);
        await index.maintain(signal);
        expect(compactions(logs)).toBe(3);
      } finally {
        meta.close();
      }
    });

    it("counts meta's writes since its last compaction across restarts", async () => {
      clock = Date.now();
      const logs: string[] = [];
      const first = await open({ optimizeEvery: 24 * 60 * 60_000, log: collect(logs) });
      await commit(first, [replace(1, ["seed"])]);
      await pass(first);
      await first.maintain(signal);
      await writeMeta(first, 100);
      await first.maintain(signal);
      logs.length = 0;
      await writeMeta(first, 99);
      // A worker that runs one pass and exits, as `seshi sync search` does under cron: the 99
      // writes before it count toward its compaction.
      const next = await open({ optimizeEvery: 24 * 60 * 60_000, log: collect(logs) });
      await writeMeta(next, 1);
      await next.maintain(signal);
      expect(compactions(logs)).toBe(1);
    });

    it("counts the meta writes of two workers running at once", async () => {
      clock = Date.now();
      const logs: string[] = [];
      const first = await open({ optimizeEvery: 24 * 60 * 60_000, log: collect(logs) });
      await commit(first, [replace(1, ["seed"])]);
      await pass(first);
      await first.maintain(signal);
      await writeMeta(first, 100);
      await first.maintain(signal);
      // Both open after that compaction, as in a rolling restart, and each writes 50 times:
      // neither's own count reaches 100, but `meta` has been written 100 times.
      const second = await open({ optimizeEvery: 24 * 60 * 60_000, log: collect(logs) });
      logs.length = 0;
      await writeMeta(first, 50);
      await writeMeta(second, 50);
      await second.maintain(signal);
      expect(compactions(logs)).toBe(1);
    });

    it("does not compact meta again right after another worker did", async () => {
      clock = Date.now();
      const out: string[] = [];
      const outgoing = await open({ optimizeEvery: 24 * 60 * 60_000, log: collect(out) });
      await commit(outgoing, [replace(1, ["seed"])]);
      await pass(outgoing);
      await outgoing.maintain(signal);
      await writeMeta(outgoing, 100);
      await outgoing.maintain(signal);
      await writeMeta(outgoing, 99);
      // The replacement opens 99 writes after the last compaction.
      const logs: string[] = [];
      const replacement = await open({ optimizeEvery: 24 * 60 * 60_000, log: collect(logs) });
      // The outgoing worker makes the 100th and compacts.
      out.length = 0;
      await writeMeta(outgoing, 1);
      await outgoing.maintain(signal);
      expect(compactions(out)).toBe(1);
      // The replacement's own count reaches 100, but `meta` has been written once since.
      await writeMeta(replacement, 1);
      await replacement.maintain(signal);
      expect(compactions(logs)).toBe(0);
      // It counts on from the outgoing worker's compaction.
      await writeMeta(replacement, 98);
      await replacement.maintain(signal);
      expect(compactions(logs)).toBe(0);
      await writeMeta(replacement, 1);
      await replacement.maintain(signal);
      expect(compactions(logs)).toBe(1);
    });

    it.each([
      ["no read consistency interval", 0],
      ["the default read consistency", undefined],
    ])(
      "writes the counts again once another worker has committed to the tables, with %s",
      async (_, readConsistency) => {
        const replacement = await open({ optimizeEvery: 24 * 60 * 60_000, readConsistency });
        await commit(replacement, [replace(1, ["first"])]);
        expect(await pass(replacement)).toBe(true);
        expect((await replacement.state()).sessions).toBe(1);
        // In a rolling restart the outgoing worker commits a session and is stopped before its
        // pass ends: no pass of the replacement reads that session again.
        const outgoing = await open({ optimizeEvery: 24 * 60 * 60_000 });
        await commit(outgoing, [replace(2, ["second"])]);
        clock += IDLE;
        expect(await pass(replacement)).toBe(true);
        expect(await replacement.state()).toMatchObject({ sessions: 2, caught_up_at: at(clock) });
        // Idle after that: nothing to write.
        const meta = await metaTable();
        try {
          const version = await meta.version();
          clock += IDLE;
          expect(await pass(replacement)).toBe(true);
          expect(await meta.version()).toBe(version);
        } finally {
          meta.close();
        }
      },
    );
  });

  describe("behind the indexer", () => {
    const formats = new FormatRegistry(BUILTIN_FORMATS);
    const line = (r: Record<string, unknown>) => `${JSON.stringify(r)}\n`;
    const PAD = ` ${"context ".repeat(260)}`;
    let store: Store;
    const services: SearchService[] = [];
    beforeEach(() => {
      store = new FsStore(join(dir, "bucket"));
    });
    afterEach(async () => {
      for (const s of services.splice(0)) await s.close();
    });

    const writer = (owner = "alice") => new StoreSeshi({ store, owner, formats });
    const log = (text: string) =>
      line({ role: "meta", source: "trajectory" }) +
      line({ role: "user", content: `${text}${PAD}`, timestamp: "2026-11-01T10:00:00Z" }) +
      line({ role: "assistant", content: "done", timestamp: "2026-11-01T10:00:00Z" });

    it("writes nothing to meta on an idle pass, and at once on one that indexes an upload", async () => {
      await writer().ingest({ format: "trajectory", session_id: "s1", transcript: log("first") });
      const location = join(dir, "idle");
      const s = new SearchService({
        store,
        deployment: "d",
        settings: { events: EVENTS },
        open: lanceIndex({ uri: location, readConsistency: 0 }),
        feed: true,
      });
      services.push(s);
      await s.catchUp();
      const root = await connect(location);
      const meta = await root.openTable("meta");
      const version = async () => {
        await meta.checkoutLatest();
        return meta.version();
      };
      try {
        // The first pass counts again after the catch-up's compaction; the ones after it are idle.
        expect(await s.run()).toMatchObject({ caught_up: true, indexed: 0 });
        const idle = await version();
        for (let n = 0; n < 5; n++) {
          expect(await s.run()).toMatchObject({ caught_up: true, indexed: 0 });
        }
        expect(await version()).toBe(idle);
        await writer().ingest({
          format: "trajectory",
          session_id: "s2",
          transcript: log("second"),
        });
        expect(await s.run()).toMatchObject({ caught_up: true, indexed: 1 });
        expect(await version()).toBeGreaterThan(idle);
        expect((await s.status()).sessions).toBe(2);
        expect((await s.search(LOCAL_VIEWER, { q: "second" })).total).toBe(1);
      } finally {
        meta.close();
        root.close();
      }
    });

    it("scrubs the text a redaction backfill replaced out of its files", async () => {
      await writer().ingest({
        format: "trajectory",
        session_id: "s1",
        transcript: log("hunter2secret leaked"),
      });
      const location = join(dir, "redact");
      const s = new SearchService({
        store,
        deployment: "d",
        settings: { events: EVENTS },
        open: lanceIndex({ uri: location, readConsistency: 0, scrubEvery: 0, grace: 0 }),
      });
      services.push(s);
      await s.catchUp();
      expect(filesHolding(location, "hunter2secret")).not.toEqual([]);
      // The backfill rewrites the trace in place, under the same hash (F2.5): the index deletes
      // nothing, it updates the same rows, and only the entry's reason says the old text must go.
      const archive = archiveId("alice", "trajectory", "s1");
      const hash = (await readMetadata(store, "alice", archive))?.head as string;
      const key = keys.trace("alice", archive, hash);
      const trace = gunzipJson<Trace>((await getBytes(store, key)) as Uint8Array);
      trace.events = trace.events.map((e) =>
        e.role === "user" ? { ...e, text: "[redacted] leaked" } : e,
      );
      await store.put(key, gzipJsonDeterministic(trace));
      await appendChange(store, {
        kind: "published",
        at: new Date().toISOString(),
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
      await s.catchUp();
      expect((await s.search(LOCAL_VIEWER, { q: "hunter2secret" })).total).toBe(0);
      expect((await s.search(LOCAL_VIEWER, { q: "leaked" })).total).toBe(1);
      // The pass after the scrub drops the tables it replaced.
      await s.catchUp();
      expect(filesHolding(location, "hunter2secret")).toEqual([]);
      expect((await s.search(LOCAL_VIEWER, { q: "leaked" })).total).toBe(1);
    });

    /** A service whose index fails once before `crashAt`, in the `nth` commit after `arm()`
     * (the first by default), reading `pageSize` entries a page, up to `budget` a pass, and,
     * while it builds, gathering pages into commits of `batch` records. It counts its commits,
     * and notes the order of its commits and its upkeep (`calls`). */
    function service(
      location: string,
      crashAt?: CommitStep,
      options: {
        nth?: number;
        pageSize?: number;
        budget?: number;
        batch?: number;
        lance?: Partial<LanceIndexOptions>;
      } = {},
    ) {
      let armed = false;
      let commit = 0;
      const counted = { commits: 0, pages: [] as string[], calls: [] as string[] };
      const open = lanceIndex({
        uri: location,
        readConsistency: 0,
        ...(options.batch !== undefined ? { buildBatchRecords: options.batch } : {}),
        ...options.lance,
        beforeStep: (step) => {
          if (!armed) return;
          if (step === "events") commit++;
          if (step === crashAt && commit === (options.nth ?? 1)) {
            armed = false;
            throw new Error(`crash before ${step}`);
          }
        },
      });
      const s = new SearchService({
        store,
        deployment: "d",
        settings: { events: EVENTS },
        feed: true,
        ...(options.pageSize !== undefined
          ? {
              indexer: {
                pageSize: options.pageSize,
                ...(options.budget !== undefined ? { budget: options.budget } : {}),
              },
            }
          : {}),
        open: async (o) => {
          const index = await open(o);
          for (const upkeep of ["afterCommit", "maintain", "compact"] as const) {
            const run = index[upkeep]?.bind(index);
            if (run === undefined) continue;
            index[upkeep] = (signal) => {
              counted.calls.push(upkeep);
              return run(signal);
            };
          }
          const commitPage = index.commit.bind(index);
          index.commit = (page) => {
            counted.calls.push("commit");
            counted.commits++;
            const ids = page.updates.map((u) => u.session.session_id);
            counted.pages.push(`${page.owner}:${ids.join(",")}${"-".repeat(page.removals.length)}`);
            return commitPage(page);
          };
          return index;
        },
      });
      services.push(s);
      return {
        s,
        counted,
        arm: () => {
          armed = crashAt !== undefined;
          commit = 0;
        },
      };
    }

    /** What a search, the status and the feed copy show. */
    async function snapshot(s: SearchService) {
      const found: Record<string, string[]> = {};
      for (const q of ["alpha", "beta", "gamma", "delta", "context", "epsil*"]) {
        found[q] = (await s.search(LOCAL_VIEWER, { q, matches: 3 })).results
          .map((r) => `${r.owner}/${r.session_id}:${r.hits}:${r.matches.length}`)
          .sort();
      }
      const { sessions, events } = await s.status();
      const feed = (await s.changes({ limit: 1000 })).entries.map(
        // Keys hold the time they were written: compare what they say.
        (e) => `${e.entry.owner}/${e.entry.session_id}:${e.entry.kind}`,
      );
      return { found, sessions, events, feed };
    }

    async function scenario({ s, arm }: ReturnType<typeof service>, crash: boolean) {
      const first = await writer().ingest({
        format: "trajectory",
        session_id: "c1",
        transcript: log("alpha start"),
      });
      await writer().ingest({
        format: "trajectory",
        session_id: "r1",
        transcript: log("beta before"),
      });
      await writer().ingest({
        format: "trajectory",
        session_id: "t1",
        transcript: log("gamma doomed"),
      });
      await writer("bob").ingest({
        format: "trajectory",
        session_id: "b1",
        transcript: log("delta bob"),
      });
      await s.catchUp();
      // A continuation, a replace, a tombstone and a new session, in one page.
      await writer().ingest({
        format: "trajectory",
        session_id: "c1",
        transcript: line({
          role: "user",
          content: "epsilon continued",
          timestamp: "2026-11-01T10:00:01Z",
        }),
        offset: first.bytes_total,
      });
      await writer().ingest({
        format: "trajectory",
        session_id: "r1",
        transcript: log("beta rewritten epsilonic"),
        replace: true,
      });
      await tombstone({ store, owner: "alice", format: "trajectory", session_id: "t1" });
      await writer().ingest({
        format: "trajectory",
        session_id: "n1",
        transcript: log("alpha new"),
      });
      if (crash) {
        arm();
        await expect(s.catchUp()).rejects.toThrow(/crash before/);
      }
      await s.catchUp();
      return snapshot(s);
    }

    /** Every session of `scenario`, written before the index is first built, so that the
     * build's pages name sessions again: a continuation, a replace and a tombstone. */
    async function buildScenario({ s, arm }: ReturnType<typeof service>, crash: boolean) {
      const first = await writer().ingest({
        format: "trajectory",
        session_id: "c1",
        transcript: log("alpha start"),
      });
      for (const [id, text] of [
        ["r1", "beta before"],
        ["t1", "gamma doomed"],
        ["x1", "zeta one"],
        ["x2", "zeta two"],
      ] as const) {
        await writer().ingest({ format: "trajectory", session_id: id, transcript: log(text) });
      }
      await writer("bob").ingest({
        format: "trajectory",
        session_id: "b1",
        transcript: log("delta bob"),
      });
      await writer().ingest({
        format: "trajectory",
        session_id: "c1",
        transcript: line({
          role: "user",
          content: "epsilon continued",
          timestamp: "2026-11-01T10:00:01Z",
        }),
        offset: first.bytes_total,
      });
      await writer().ingest({
        format: "trajectory",
        session_id: "r1",
        transcript: log("beta rewritten epsilonic"),
        replace: true,
      });
      await tombstone({ store, owner: "alice", format: "trajectory", session_id: "t1" });
      await writer().ingest({
        format: "trajectory",
        session_id: "n1",
        transcript: log("alpha new"),
      });
      if (crash) {
        arm();
        await expect(s.catchUp()).rejects.toThrow(/crash before/);
      }
      await s.catchUp();
      return snapshot(s);
    }

    it("commits a build's pages gathered, and each page on its own once caught up", async () => {
      const paged = service(join(dir, "paged"), undefined, { pageSize: 2, batch: 0 });
      const clean = await buildScenario(paged, false);
      const pagedCommits = paged.counted.commits;
      for (const s of services.splice(0)) await s.close();
      rmSync(join(dir, "bucket"), { recursive: true, force: true });
      const gathered = service(join(dir, "gathered"), undefined, { pageSize: 2 });
      expect(await buildScenario(gathered, false)).toEqual(clean);
      // Alice's ten entries are five pages, and bob's one is one: a commit for each owner.
      expect(pagedCommits).toBe(6);
      expect(gathered.counted.commits).toBe(2);
      // Caught up, each page is committed on its own, so it is searchable at once.
      for (let i = 0; i < 4; i++) {
        await writer().ingest({
          format: "trajectory",
          session_id: `later${i}`,
          transcript: log(`theta ${i}`),
        });
      }
      const before = gathered.counted.commits;
      await gathered.s.catchUp();
      expect(gathered.counted.commits - before).toBeGreaterThanOrEqual(2);
      expect((await gathered.s.search(LOCAL_VIEWER, { q: "theta" })).total).toBe(4);
    });

    it("compacts between the pages of one pass, once optimizeRows rows are unindexed", async () => {
      const compacted: number[] = [];
      const note = (l: string) => {
        const rows = l.match(/trigger=rows .*unindexed_rows=(\d+)/)?.[1];
        if (rows !== undefined) compacted.push(Number(rows));
      };
      const { s, counted } = service(join(dir, "busy"), undefined, {
        pageSize: 2,
        lance: {
          optimizeRows: 4,
          optimizeCommits: 1_000,
          optimizeEvery: 60 * 60_000,
          // A clock that stands still, so no compaction takes long enough to make the next wait.
          now: () => clock,
          log: { info: note, warn: note, error: note },
        },
      });
      await writer().ingest({ format: "trajectory", session_id: "first", transcript: log("iota") });
      await s.catchUp();
      const perSession = (await s.status()).events;
      const perPage = 2 * perSession;
      expect(perPage).toBeLessThan(8);
      compacted.length = 0;
      counted.commits = 0;

      // Ten sessions, two to a page, read in one pass. That is far below its budget of 5,000
      // entries, and under optimizeCommits. The pass used to end with every one of their rows
      // unindexed. Now none waits more than a page past optimizeRows.
      for (let i = 0; i < 10; i++) {
        await writer().ingest({
          format: "trajectory",
          session_id: `busy${i}`,
          transcript: log(`iota ${i}`),
        });
      }
      const run = await s.run();
      expect(run).toMatchObject({ more: false, caught_up: true });
      // Five pages of two, and one more for the listing that found the feed's end.
      expect(counted.commits).toBeGreaterThanOrEqual(5);
      expect(compacted.length).toBeGreaterThanOrEqual(2);
      for (const rows of compacted) {
        expect(rows).toBeGreaterThanOrEqual(4);
        expect(rows).toBeLessThan(4 + perPage);
      }
      expect((await s.search(LOCAL_VIEWER, { q: "iota" })).total).toBe(11);
    });

    it("gives the index its turn after each page that more of the pass follows, not before the pass's own upkeep", async () => {
      const quiet = { optimizeRows: 1_000_000, optimizeCommits: 1_000, optimizeEvery: 60 * 60_000 };
      const { s, counted } = service(join(dir, "turns"), undefined, {
        pageSize: 2,
        lance: { ...quiet, now: () => clock },
      });
      await writer().ingest({ format: "trajectory", session_id: "first", transcript: log("iota") });
      await s.catchUp();
      for (let i = 0; i < 5; i++) {
        await writer().ingest({
          format: "trajectory",
          session_id: `turn${i}`,
          transcript: log(`iota ${i}`),
        });
      }
      counted.calls.length = 0;
      expect(await s.run()).toMatchObject({ more: false, caught_up: true });
      /** A pass of `calls`: each commit followed by the index's turn, but the last, which
       * `upkeep` follows. */
      const turns = (calls: string[], upkeep: string) => {
        const commits = calls.filter((c) => c === "commit").length;
        return [
          ...Array.from({ length: commits - 1 }, () => ["commit", "afterCommit"]).flat(),
          "commit",
          upkeep,
        ];
      };
      // Every commit but the last is followed by the index's turn. The last is followed by
      // maintain(), which compacts whatever is due, so a turn there would compact twice.
      expect(counted.calls.filter((c) => c === "commit").length).toBeGreaterThanOrEqual(3);
      expect(counted.calls).toEqual(turns(counted.calls, "maintain"));

      // A pass that stops at its budget runs compact() next, and gives no turn before it.
      for (const closing of services.splice(0)) await closing.close();
      const spent = service(join(dir, "turns"), undefined, {
        pageSize: 2,
        budget: 2,
        lance: { ...quiet, now: () => clock },
      });
      for (let i = 5; i < 9; i++) {
        await writer().ingest({
          format: "trajectory",
          session_id: `turn${i}`,
          transcript: log(`iota ${i}`),
        });
      }
      expect(await spent.s.run()).toMatchObject({ more: true });
      expect(spent.counted.calls.at(-1)).toBe("compact");
      expect(spent.counted.calls).toEqual(turns(spent.counted.calls, "compact"));
    });

    /** A page of `q`'s matches, newest first, one session to a page. */
    const pageOf = async (from: SearchService, cursor?: string) => {
      const found = await from.search(LOCAL_VIEWER, {
        q: "common",
        sort: "recent",
        limit: 1,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      return {
        ids: found.results.map((r) => r.session_id),
        total: found.total,
        cursor: found.cursor,
        partial: found.partial,
      };
    };

    it("pages with plain offsets, reads each page as a first page would be, and says partial for each alone", async () => {
      const location = join(dir, "paging");
      const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
      const ingest = async (id: string, text: string) => {
        // Apart in time, so `sort=recent` orders them as they were written.
        await pause();
        await writer().ingest({ format: "trajectory", session_id: id, transcript: log(text) });
      };
      const quiet = { optimizeRows: 1_000_000, optimizeCommits: 1_000, optimizeEvery: 60 * 60_000 };
      const first = service(location, undefined, { lance: { ...quiet, now: () => clock } });
      await ingest("one", "common one");
      await first.s.catchUp();
      const perSession = (await first.s.status()).events;
      for (const closing of services.splice(0)) await closing.close();

      // A search scans one session's records, and reads the index alone past that.
      const { s } = service(location, undefined, {
        lance: { ...quiet, scanRows: perSession, now: () => clock },
      });
      await ingest("two", "common two");
      await s.run();
      clock += 60 * 60_000;
      await s.run();
      const page = (cursor?: string) => pageOf(s, cursor);

      // "three" is committed and not indexed yet: every page scans it, and it comes first.
      await ingest("three", "common three");
      await s.run();
      const whole = await page();
      expect(whole).toEqual({ ids: ["three"], total: 3, cursor: "1" });
      expect(await page("1")).toEqual({ ids: ["two"], total: 3, cursor: "2" });
      expect(await page("2")).toEqual({ ids: ["one"], total: 3 });

      // An upload with no match in it takes the unindexed records past scanRows. Every page is
      // now read from the index alone, which holds "two" and "one", and each says so. The
      // cursor of the whole first page is an offset into these two: "two" is skipped, as a
      // session is when an upload or a compaction changes the matches between two pages.
      await ingest("other", "zeta");
      await s.run();
      expect(await page()).toEqual({ ids: ["two"], total: 2, cursor: "1", partial: true });
      expect(await page(whole.cursor)).toEqual({ ids: ["one"], total: 2, partial: true });
      // A cursor past the last match ends the paging: no page sends the client back.
      expect(await page("2")).toEqual({ ids: [], total: 2, partial: true });

      // Once the worker has compacted, the same cursors page the whole answer, not partial.
      clock += 60 * 60_000;
      await s.run();
      expect(await page()).toEqual({ ids: ["three"], total: 3, cursor: "1" });
      expect(await page("1")).toEqual({ ids: ["two"], total: 3, cursor: "2" });
      expect(await page("2")).toEqual({ ids: ["one"], total: 3 });
      // A cursor is a number and nothing else, as every released server gives and takes.
      expect(await page("0")).toEqual(await page());
      await expect(page("p1")).rejects.toBeInstanceOf(SearchQueryError);
    });

    it("ends a client's paging across API instances that hold different versions or scan_rows, with no loop and no refused cursor", async () => {
      const location = join(dir, "replicas");
      const quiet = { optimizeRows: 1_000_000, optimizeCommits: 1_000, optimizeEvery: 60 * 60_000 };
      const worker = await openLanceIndex(
        { uri: location, readConsistency: 0, now: () => clock, ...quiet },
        { deployment: "d", events: EVENTS },
      );
      opened.push(worker);
      const at = (seconds: number) => new Date(clock + seconds * 1000).toISOString();
      await commit(worker, [
        replace(1, ["common one"], { updated_at: at(1) }),
        replace(2, ["common two"], { updated_at: at(2) }),
      ]);
      await pass(worker);
      await worker.maintain(new AbortController().signal);

      /** An API instance: it reads the index, and never writes it. */
      const instance = (lance: Partial<LanceIndexOptions>) => {
        const reader = new SearchService({
          store,
          deployment: "d",
          settings: { events: EVENTS },
          verify: false,
          shared: true,
          readOnly: true,
          open: lanceIndex({ uri: location, now: () => clock, ...lance }),
        });
        services.push(reader);
        return reader;
      };
      // Instances that keep the version they first read for an hour.
      const stale = instance({ readConsistency: 3600, scanRows: 1 });
      const fresh = instance({ readConsistency: 3600, scanRows: 1 });
      const wider = instance({ readConsistency: 3600, scanRows: 20 });

      /** Follows every cursor from `first`, each page from the next of `instances` in turn,
       * as a load balancer would send them. The pages, or a throw when an instance refuses a
       * cursor or the pages do not end. */
      const follow = async (first: SearchService, instances: SearchService[]) => {
        const pages = [await pageOf(first)];
        for (let i = 0; pages.at(-1)?.cursor !== undefined; i++) {
          if (pages.length > 8) throw new Error(`paging did not end: ${JSON.stringify(pages)}`);
          const next = instances[i % instances.length] as SearchService;
          pages.push(await pageOf(next, pages.at(-1)?.cursor));
        }
        return pages;
      };

      // `stale` reads the two indexed sessions, and keeps that version.
      expect(await pageOf(stale)).toEqual({ ids: ["s2"], total: 2, cursor: "1" });
      // Two rows committed since: `fresh` and `wider` load a version with them. For `fresh`
      // they are past scanRows, so it reads the index alone. `wider` scans them.
      await commit(worker, [
        replace(3, ["common newest"], { updated_at: at(3) }),
        replace(4, ["unrelated"], { updated_at: at(4) }),
      ]);

      // Different versions. `stale` holds s2 and s1, and so does the index alone.
      const versions = await follow(stale, [fresh, stale]);
      expect(versions.map((p) => p.cursor)).toEqual(["1", undefined]);
      expect(versions.map((p) => p.ids)).toEqual([["s2"], ["s1"]]);
      expect(versions.map((p) => p.partial)).toEqual([undefined, true]);

      // Different scan_rows. `wider` scans, so its matches start with s3: the offset shifts
      // by one and s2 comes twice. Each page says for itself whether it left rows out.
      const settings = await follow(fresh, [wider, fresh]);
      expect(settings.map((p) => p.cursor)).toEqual(["1", "2", undefined]);
      expect(settings.map((p) => p.ids)).toEqual([["s2"], ["s2"], []]);
      expect(settings.map((p) => p.partial)).toEqual([true, undefined, true]);

      // The other way round, the index alone has one match fewer, and s2 is skipped.
      const scanned = await follow(wider, [fresh, wider]);
      expect(scanned.map((p) => p.cursor)).toEqual(["1", undefined]);
      expect(scanned.map((p) => p.ids)).toEqual([["s3"], ["s1"]]);
      expect(scanned.map((p) => p.partial)).toEqual([undefined, true]);

      // Two more rows, and two instances that load them: one reads the index alone and one
      // never compares the count. Whichever instance gives the first page and whichever two
      // take turns after it, every cursor is a plain offset that every instance accepts, each
      // is larger than the one before, and the pages end.
      await commit(worker, [
        replace(5, ["common latest"], { updated_at: at(5) }),
        replace(6, ["unrelated"], { updated_at: at(6) }),
      ]);
      const late = instance({ readConsistency: 3600, scanRows: 1 });
      const never = instance({ readConsistency: 3600, scanRows: 0 });
      const all = [stale, fresh, wider, late, never];
      for (const first of all) {
        for (const a of all) {
          for (const b of all) {
            const pages = await follow(first, [a, b]);
            const cursors = pages.slice(0, -1).map((p) => p.cursor as string);
            expect(cursors.every((c) => /^\d+$/.test(c))).toBe(true);
            expect(cursors.map(Number)).toEqual(cursors.map((_, i) => i + 1));
            expect(pages.length).toBeLessThanOrEqual(4);
          }
        }
      }
    });

    // A test for each step a commit can stop before, each against the same clean run. The clean
    // run is made by the first test that needs it and kept once it succeeds: a step can also be
    // run on its own, and a run that failed is made again by the next test.
    type Snapshot = Awaited<ReturnType<typeof snapshot>>;

    /** Clears what the test's last run left, for another run in the same test. */
    async function fresh() {
      for (const s of services.splice(0)) await s.close();
      rmSync(join(dir, "bucket"), { recursive: true, force: true });
    }

    // Pages of two entries. Gathered into one commit, alice's pages name c1, r1 and t1 twice;
    // gathered into commits of six records or more (a session here is about three), the crash
    // is in the second, after the first moved the cursor.
    describe.each([
      { batch: 1000, nth: 1, commits: ["alice:c1,r1,x1,x2,n1-", "bob:b1"] },
      { batch: 6, nth: 2, commits: ["alice:c1,r1", "alice:x1,x2,c1-", "alice:r1,n1-", "bob:b1"] },
    ])("a build gathered into commits of $batch records", ({ commits, ...options }) => {
      let built: { clean: Snapshot; pages: string[] } | undefined;
      const cleanBuild = async () => {
        built ??= await (async () => {
          const run = service(join(dir, "clean"), undefined, { pageSize: 2, ...options });
          return { clean: await buildScenario(run, false), pages: run.counted.pages };
        })();
        return built;
      };

      it("gathers its pages into those commits", async () => {
        const { clean, pages } = await cleanBuild();
        expect(pages).toEqual(commits);
        expect(clean.found.gamma).toEqual([]);
        expect(clean.found.alpha).toHaveLength(2);
        expect(clean.found["epsil*"].length).toBeGreaterThan(0);
      });

      it.each(COMMIT_STEPS)(
        "is repaired by reading its pages again when a commit stopped before %s",
        async (step) => {
          const { clean } = await cleanBuild();
          await fresh();
          const crashed = await buildScenario(
            service(join(dir, `crash-${step}`), step, { pageSize: 2, ...options }),
            true,
          );
          expect(crashed).toEqual(clean);
        },
      );
    });

    describe("a page committed on its own", () => {
      let built: Snapshot | undefined;
      const cleanRun = async () => {
        built ??= await scenario(service(join(dir, "clean")), false);
        return built;
      };

      it("is indexed whole", async () => {
        const clean = await cleanRun();
        expect(clean.found.gamma).toEqual([]);
        expect(clean.found.alpha).toHaveLength(2);
        expect(clean.found["epsil*"].length).toBeGreaterThan(0);
      });

      it.each(COMMIT_STEPS)(
        "is repaired by reading the page again when it stopped before %s",
        async (step) => {
          const clean = await cleanRun();
          await fresh();
          const crashed = await scenario(service(join(dir, `crash-${step}`), step), true);
          expect(crashed).toEqual(clean);
        },
      );
    });
  });
});
