import { statSync, utimesSync } from "node:fs";
import { type DuckDBConnection, DuckDBInstance, type DuckDBType } from "@duckdb/node-api";
import {
  type DuckdbRequest,
  SQL_QUERIES_ENV,
  SQL_RECYCLE_ENV,
  SQL_SHARED_ENV,
} from "@seshi/search";
import { describe, expect, it, vi } from "vitest";
import {
  DuckdbEngine,
  jsonValue,
  maskValues,
  prepareKind,
  queriesOf,
  recycleBytesOf,
  storageSecret,
  viewsNamed,
} from "./engine";
import { DUCKDB_EXTENSIONS_ENV, SQL_STORAGE_ENV } from "./env";
import { lanceExtensions } from "./testing";

describe("jsonValue", () => {
  it("gives integers as numbers at any depth: lists, arrays, structs, maps, unions", async () => {
    const connection = await (await DuckDBInstance.create(":memory:")).connect();
    const reader = await connection.runAndReadAll(
      "SELECT 1::BIGINT AS n, [1::BIGINT, NULL] AS l, {'a': 3::BIGINT, 'b': [4::HUGEINT]} AS s, map([5::BIGINT], [6::BIGINT]) AS m, [7::BIGINT, 8]::BIGINT[2] AS arr, union_value(n := 9::BIGINT) AS u, 1.5::DECIMAL(4,1) AS d, ['x'] AS t, 18446744073709551615::UBIGINT AS big",
    );
    const types = reader.columnTypes();
    const row = (reader.getRowsJson()[0] ?? []).map((v, i) => jsonValue(v, types[i] as DuckDBType));
    expect(row).toEqual([
      1,
      [1, null],
      { a: 3, b: [4] },
      [{ key: 5, value: 6 }],
      [7, 8],
      { tag: "n", value: 9 },
      1.5,
      ["x"],
      "18446744073709551615",
    ]);
    connection.closeSync();
  });
});

describe("storageSecret", () => {
  it("makes no secret for a folder index", () => {
    expect(storageSecret(undefined)).toBeUndefined();
  });

  it("gives a credential as PROVIDER config, and leaves none to the machine's credential chain", () => {
    expect(
      storageSecret(JSON.stringify({ google_service_account_key: "{}", aws_region: "x" })),
    ).toContain("PROVIDER config");
    expect(storageSecret({ google_storage_token: "tok-123" })).toContain(
      "PROVIDER config, STORAGE_OPTIONS map(['google_storage_token']::VARCHAR[], ['tok-123']::VARCHAR[])",
    );
    expect(
      storageSecret({
        aws_access_key_id: "ASIA",
        aws_secret_access_key: "s",
        aws_session_token: "t",
        aws_region: "us-west-2",
      }),
    ).toContain("PROVIDER config");
    expect(storageSecret("{}")).toContain("PROVIDER credential_chain");
    expect(storageSecret(JSON.stringify({ aws_region: "us-east-1" }))).toContain(
      "PROVIDER credential_chain, STORAGE_OPTIONS map(['aws_region']::VARCHAR[], ['us-east-1']::VARCHAR[])",
    );
    // A key file as Google writes it: JSON over several lines.
    const key = '{\n  "type": "service_account",\n  "private_key": "-----BEGIN-----\\nabc\\n"\n}\n';
    expect(storageSecret(JSON.stringify({ google_service_account_key: key }))).toContain(
      `['${key}']::VARCHAR[]`,
    );
    expect(() => storageSecret({ google_storage_token: "bad\0token" })).toThrow(/NUL/);
    expect(() => storageSecret({ "google_storage_token\n": "tok" })).toThrow(/control character/);
  });

  it("masks every option value, and each line of one, in an error about the secret", () => {
    const options = { google_service_account_key: '{\n  "private_key": "s3cr3t-line"\n}', a: "ab" };
    const said = maskValues(
      `Invalid Input Error: near "  "private_key": "s3cr3t-line"" in ${options.google_service_account_key}`,
      options,
    );
    expect(said).not.toContain("s3cr3t-line");
    expect(said).toContain("Invalid Input Error");
    expect(maskValues("x", "not json")).toBe("the storage options are not JSON");
  });

  it("executes a DuckDB query with per-query request.setup.storage_options", async () => {
    const engine = new DuckdbEngine();
    const res = await engine.run({
      id: "q1",
      engine: "duckdb",
      sql: "SELECT 1 AS ok",
      setup: {
        tables: { sessions: "", events: "", llm_calls: "" },
        views: [],
        storage_options: {
          google_storage_token: "short-lived-token",
        },
      },
      limits: {
        max_rows: 10,
        max_bytes: 65536,
        timeout_ms: 5000,
      },
    });
    // When the lance extension is not installed in the unit test env, DuckdbEngine reports
    // unavailable cleanly; when it is installed, the query executes with the per-query secret.
    if (!res.ok) {
      expect(res.error.kind).toBe("unavailable");
    } else {
      expect(res.rows).toEqual([[1]]);
      // Each phase is timed, and together they are the whole of elapsed_ms (to rounding).
      const t = res.timings;
      expect(t).toBeDefined();
      const sum =
        (t?.setup_ms ?? 0) + (t?.check_ms ?? 0) + (t?.prepare_ms ?? 0) + (t?.execute_ms ?? 0);
      expect(Math.abs(sum - res.elapsed_ms)).toBeLessThanOrEqual(3);
    }
  });
});

describe("prepareKind", () => {
  it("keeps the statement's own errors as bind, and nothing that opened the index", () => {
    expect(prepareKind('Binder Error: Referenced column "x" not found')).toBe("bind");
    expect(prepareKind('Parser Error: syntax error at or near "FROM"')).toBe("bind");
    expect(prepareKind("Catalog Error: Table with name t does not exist!")).toBe("bind");
    // A member gets seshi's words for these, not a URI naming the index's bucket.
    expect(
      prepareKind("IO Error: Generic S3 error: s3://bucket/prefix/search/d/g1/events.lance: 503"),
    ).toBe("runtime");
    expect(prepareKind("Out of Memory Error: failed to allocate")).toBe("memory");
  });
});

describe("several statements at once (SESHI_SQL_QUERIES)", () => {
  /** A statement over no table, run by `engine` with these limits. */
  const run = (
    engine: DuckdbEngine,
    id: string,
    sql: string,
    limits: Partial<DuckdbRequest["limits"]> = {},
  ) =>
    engine.run({
      id,
      engine: "duckdb",
      sql,
      setup: { tables: { sessions: "", events: "", llm_calls: "" }, views: [] },
      limits: { max_rows: 10, max_bytes: 65_536, timeout_ms: 30_000, threads: 1, ...limits },
    });
  /** `range()` and `generate_series()` are refused by the statement check: count instead. */
  const upTo = (n: number) =>
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n}) `;
  /** About a second of one thread. */
  const SLOW = `${upTo(300_000)}SELECT sum(hash(i)) AS s FROM n`;
  const FOREVER = `${upTo(1e12)}SELECT count(*) FROM n`;

  async function engineOf(queries: number): Promise<DuckdbEngine> {
    const engine = new DuckdbEngine({
      [DUCKDB_EXTENSIONS_ENV]: await lanceExtensions(),
      [SQL_QUERIES_ENV]: String(queries),
    });
    await engine.warm();
    return engine;
  }

  it("reads its statements at once from SESHI_SQL_QUERIES, 1 to 16", () => {
    expect(queriesOf({})).toBe(1);
    expect(queriesOf({ [SQL_QUERIES_ENV]: "4" })).toBe(4);
    expect(queriesOf({ [SQL_QUERIES_ENV]: "0" })).toBe(1);
    expect(queriesOf({ [SQL_QUERIES_ENV]: "99" })).toBe(16);
  });

  it("reads SESHI_SQL_RECYCLE_BYTES as a whole number of bytes, else no limit", () => {
    expect(recycleBytesOf({})).toBe(Infinity);
    expect(recycleBytesOf({ [SQL_RECYCLE_ENV]: "1048576" })).toBe(1048576);
    expect(recycleBytesOf({ [SQL_RECYCLE_ENV]: "0" })).toBe(Infinity);
    expect(recycleBytesOf({ [SQL_RECYCLE_ENV]: "lots" })).toBe(Infinity);
  });

  it("runs three at the same time, each in its own database", async () => {
    const engine = await engineOf(3);
    const started = performance.now();
    const answers = await Promise.all(["a", "b", "c"].map((id) => run(engine, id, SLOW)));
    const wall = performance.now() - started;
    for (const answer of answers) expect(answer).toMatchObject({ ok: true });
    // One after the other, the wall time would be their sum.
    const sum = answers.reduce((n, a) => n + (a.ok ? a.elapsed_ms : 0), 0);
    expect(wall).toBeLessThan(sum * 0.8);
    expect(answers.map((a) => a.id)).toEqual(["a", "b", "c"]);
  }, 60_000);

  it("interrupts one past its timeout while the others finish", async () => {
    const engine = await engineOf(3);
    const [late, ...rest] = await Promise.all([
      run(engine, "late", FOREVER, { timeout_ms: 300 }),
      run(engine, "b", "SELECT 42 AS n"),
      run(engine, "c", SLOW),
    ]);
    expect(late).toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(rest).toMatchObject([
      { ok: true, rows: [[42]] },
      { ok: true, rows: [[expect.anything()]] },
    ]);
  }, 60_000);

  it("answers one past its own memory_limit memory, and the others normally", async () => {
    const engine = await engineOf(2);
    const [big, small] = await Promise.all([
      run(
        engine,
        "big",
        `${upTo(400_000)}SELECT length(string_agg(i::VARCHAR || '${"x".repeat(60)}', ',')) FROM n`,
        {
          memory_bytes: 16 * 1024 ** 2,
        },
      ),
      run(engine, "small", "SELECT 7 AS n"),
    ]);
    expect(big).toMatchObject({ ok: false, error: { kind: "memory" } });
    expect(small).toMatchObject({ ok: true, rows: [[7]] });
  }, 60_000);

  it("stops a statement the pool cancels, and answers it memory", async () => {
    const engine = await engineOf(2);
    const forever = run(engine, "hog", FOREVER);
    await new Promise((r) => setTimeout(r, 500));
    engine.cancel("hog");
    expect(await forever).toMatchObject({
      ok: false,
      error: { kind: "memory", message: expect.stringContaining("stopped") },
    });
    engine.cancel("not-running");
    expect(await run(engine, "next", "SELECT 1 AS one")).toMatchObject({ ok: true });
  }, 60_000);

  it("stops a statement cancelled before it had a database, before it runs", async () => {
    const engine = await engineOf(1);
    const early = run(engine, "early", FOREVER);
    engine.cancel("early");
    expect(await early).toMatchObject({ ok: false, error: { kind: "memory" } });
  }, 60_000);
});

describe("viewsNamed", () => {
  const views = [
    "CREATE TEMP VIEW sessions AS SELECT 1",
    "CREATE TEMP VIEW events AS SELECT 1",
    "CREATE TEMP VIEW llm_calls AS SELECT 1",
  ];
  const names = (sql: string) => viewsNamed(views, sql).map((v) => v.split(" ")[3]);

  it("makes only the views a statement names, in any case or quoting", () => {
    expect(names("SELECT count(*) FROM sessions")).toEqual(["sessions"]);
    expect(names('SELECT * FROM "LLM_CALLS" c JOIN Sessions s USING (owner)')).toEqual([
      "sessions",
      "llm_calls",
    ]);
    expect(names("SELECT 1")).toEqual([]);
    // Another identifier that holds the name is not the name.
    expect(names("WITH my_events AS (SELECT 1) SELECT * FROM my_events")).toEqual([]);
    // A mention anywhere makes the view, so one that is read is never left out.
    expect(names("SELECT 'events' AS word")).toEqual(["events"]);
    expect(viewsNamed(["CREATE OR REPLACE something"], "SELECT 1")).toHaveLength(1);
  });
});

describe("one database for a worker's statements (SESHI_SQL_SHARED)", () => {
  /** `sql` run by `engine`, with `views` made for it. */
  const run = (engine: DuckdbEngine, id: string, sql: string, views: string[] = []) =>
    engine.run({
      id,
      engine: "duckdb",
      sql,
      setup: { tables: { sessions: "", events: "", llm_calls: "" }, views },
      limits: {
        max_rows: 10,
        max_bytes: 65_536,
        timeout_ms: 30_000,
        threads: 1,
        memory_bytes: 64 * 1024 ** 2,
      },
    });
  /** The database the engine shares, if it has one open. */
  const sharedOf = (engine: DuckdbEngine) =>
    (
      engine as unknown as {
        shared?: { warm: { instance: DuckDBInstance; connection: DuckDBConnection } };
      }
    ).shared?.warm;

  async function engineOf(env: Record<string, string> = {}): Promise<DuckdbEngine> {
    const engine = new DuckdbEngine({
      [DUCKDB_EXTENSIONS_ENV]: await lanceExtensions(),
      [SQL_QUERIES_ENV]: "2",
      [SQL_SHARED_ENV]: "1",
      ...env,
    });
    await engine.warm();
    return engine;
  }

  it("keeps the database, and gives each statement its own views", async () => {
    const engine = await engineOf();
    expect(
      await run(engine, "a", "SELECT n FROM sessions", [
        "CREATE TEMP VIEW sessions AS SELECT 42 AS n",
      ]),
    ).toMatchObject({ ok: true, rows: [[42]] });
    const first = sharedOf(engine)?.instance;
    expect(first).toBeDefined();
    // The next statement finds no view it was not given.
    expect(await run(engine, "b", "SELECT n FROM sessions")).toMatchObject({ ok: false });
    expect(
      await run(engine, "c", "SELECT n FROM sessions", [
        "CREATE TEMP VIEW sessions AS SELECT 7 AS n",
      ]),
    ).toMatchObject({ ok: true, rows: [[7]] });
    expect(sharedOf(engine)?.instance).toBe(first);
    // Locked down once, with memory for both statements at once.
    const shared = sharedOf(engine)?.connection as DuckDBConnection;
    const settings = await shared.runAndReadAll(
      "SELECT current_setting('lock_configuration'), current_setting('enable_external_access')",
    );
    expect(settings.getRows()[0]).toEqual([true, false]);
    // UTC for every connection, not only the one that opened it.
    const instance = sharedOf(engine)?.instance as DuckDBInstance;
    const other = await instance.connect();
    const zone = await other.runAndReadAll("SELECT current_setting('TimeZone')");
    other.closeSync();
    expect(zone.getRows()[0]).toEqual(["UTC"]);
  }, 60_000);

  it("gives statements at once their own credentials, one write at a time", async () => {
    const engine = await engineOf();
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        engine.run({
          id: `s${i}`,
          engine: "duckdb",
          sql: `SELECT ${i} AS n`,
          setup: {
            tables: { sessions: "", events: "", llm_calls: "" },
            views: [],
            storage_options: { aws_region: `us-east-${i}` },
          },
          limits: { max_rows: 10, max_bytes: 65_536, timeout_ms: 30_000 },
        }),
      ),
    );
    expect(answers.map((a) => a.ok)).toEqual(Array(8).fill(true));
  }, 60_000);

  it("gives each statement the storage credential again, on the same database", async () => {
    const engine = await engineOf({
      [SQL_STORAGE_ENV]: JSON.stringify({ aws_region: "us-east-1" }),
    });
    expect(await run(engine, "a", "SELECT 1 AS one")).toMatchObject({ ok: true });
    expect(await run(engine, "b", "SELECT 2 AS two")).toMatchObject({ ok: true, rows: [[2]] });
  }, 60_000);

  it("replaces the database past SESHI_SQL_RECYCLE_BYTES, and answers all the same", async () => {
    const engine = await engineOf({ [SQL_RECYCLE_ENV]: String(2 ** 20) });
    // Resident memory as the database opens, then 2 MiB more once its statement is done.
    let resident = 100 * 2 ** 20;
    const rss = vi.spyOn(process.memoryUsage, "rss").mockImplementation(() => resident);
    try {
      expect(await run(engine, "a", "SELECT 1 AS one")).toMatchObject({ ok: true });
      expect(sharedOf(engine)).toBeDefined();
      resident += 2 * 2 ** 20;
      expect(await run(engine, "b", "SELECT 1 AS one")).toMatchObject({ ok: true });
    } finally {
      rss.mockRestore();
    }
    expect(sharedOf(engine)).toBeUndefined();
    expect(await run(engine, "c", "SELECT 2 AS two")).toMatchObject({ ok: true, rows: [[2]] });
  }, 60_000);

  it.each([
    ["a view", "CREATE VIEW main.left_behind AS SELECT 1"],
    [
      "a secret",
      "CREATE SECRET left_behind (TYPE lance, PROVIDER config, STORAGE_OPTIONS map(['aws_region']::VARCHAR[], ['us-east-1']::VARCHAR[]))",
    ],
  ])(
    "replaces the database when a statement leaves %s in its catalog",
    async (_, left) => {
      const engine = await engineOf();
      expect(await run(engine, "a", "SELECT 1 AS one")).toMatchObject({ ok: true });
      const first = sharedOf(engine);
      // What the statement check refuses, done behind its back.
      const behind = first?.connection as DuckDBConnection;
      await behind.run(left);
      expect(await run(engine, "b", "SELECT 2 AS two")).toMatchObject({ ok: true });
      expect(await run(engine, "c", "SELECT 3 AS three")).toMatchObject({ ok: true, rows: [[3]] });
      expect(sharedOf(engine)?.instance).toBeDefined();
      expect(sharedOf(engine)?.instance).not.toBe(first?.instance);
    },
    60_000,
  );

  it("stops a statement the pool cancels for memory, and replaces the database", async () => {
    const engine = await engineOf();
    expect(await run(engine, "a", "SELECT 1 AS one")).toMatchObject({ ok: true });
    const first = sharedOf(engine)?.instance;
    const forever = run(
      engine,
      "hog",
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1e12) SELECT count(*) FROM n",
    );
    await new Promise((r) => setTimeout(r, 500));
    engine.cancel("hog");
    expect(await forever).toMatchObject({ ok: false, error: { kind: "memory" } });
    // Its cache went with it: what the watchdog needs freed.
    expect(sharedOf(engine)).toBeUndefined();
    expect(await run(engine, "next", "SELECT 1 AS one")).toMatchObject({ ok: true });
    expect(sharedOf(engine)?.instance).not.toBe(first);
  }, 60_000);
});

describe("the lance extension's signature", () => {
  /** The warm databases an engine holds, to read their settings before a statement locks them. */
  const warmOf = (engine: DuckdbEngine) =>
    (engine as unknown as { ready: { connection: DuckDBConnection }[] }).ready;
  /** The extension file the engine has checked in this process, if any. */
  const verifiedOf = (engine: DuckdbEngine) =>
    (engine as unknown as { verified?: { path: string } }).verified;
  const unsigned = async (connection: DuckDBConnection) =>
    (
      await connection.runAndReadAll("SELECT current_setting('allow_unsigned_extensions')")
    ).getRows()[0]?.[0];

  it("is checked by the first database, and not again while the file is the same", async () => {
    const extensions = await lanceExtensions();
    const engine = new DuckdbEngine({
      [DUCKDB_EXTENSIONS_ENV]: extensions,
      [SQL_QUERIES_ENV]: "1",
    });
    await engine.warm();
    const [first] = warmOf(engine);
    expect(await unsigned(first?.connection as DuckDBConnection)).toBe(false);
    const file = verifiedOf(engine)?.path as string;
    expect(file).toMatch(/lance\.duckdb_extension$/);
    // The first database goes to a statement; the next one opens without checking, and then
    // turns the check back on, so nothing else it loads goes unchecked.
    expect(await engine.run(request("a"))).toMatchObject({ ok: true });
    await engine.warm();
    const [second] = warmOf(engine);
    expect(await unsigned(second?.connection as DuckDBConnection)).toBe(false);
    expect(verifiedOf(engine)?.path).toBe(file);
    expect(await engine.run(request("b"))).toMatchObject({ ok: true });

    // The file changes: the next database checks it again.
    const { atime, mtime } = statSync(file);
    const before = verifiedOf(engine);
    try {
      utimesSync(file, atime, new Date(mtime.getTime() + 1000));
      // One opened before the change may be warm already: use it up.
      while (warmOf(engine).length > 0) await engine.run(request("c"));
      await engine.warm();
      expect(warmOf(engine)).toHaveLength(1);
      expect(verifiedOf(engine)).not.toEqual(before);
    } finally {
      utimesSync(file, atime, mtime);
    }
  }, 60_000);

  function request(id: string): DuckdbRequest {
    return {
      id,
      engine: "duckdb",
      sql: "SELECT 1 AS one",
      setup: { tables: { sessions: "", events: "", llm_calls: "" }, views: [] },
      limits: { max_rows: 1, max_bytes: 1_000, timeout_ms: 5_000 },
    };
  }
});
