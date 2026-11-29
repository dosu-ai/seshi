/** The `sql` fuzzer on DuckDB over a Lance index (`bun run test:sql-fuzz`, nightly; see
 * `@seshi/search`'s `fuzz.ts`): corpus mutations and generated scope probes, run by real workers
 * over the fixture index and, for the answer each must match, over reference Lance indexes
 * holding only what each caller sees. Skipped in `bun run test`. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { provideSql, SqlRefused, SqlService, sqlViews } from "@seshi/search";
import {
  FIXTURE_NOW,
  FUZZ_ENABLED,
  FUZZ_MAX_SKIPPED,
  type FuzzCallerName,
  type FuzzCheckVerdict,
  type FuzzEngine,
  fuzzOptionsFromEnv,
  fuzzReferenceSessions,
  fuzzSql,
  fuzzStatement,
  HOSTILE_ADMIN,
  reportFuzz,
  unexplainedFindings,
} from "@seshi/search/sql-testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkDuckdb, SqlUnparsed } from "./check-duckdb";
import { DUCKDB_EXTENSIONS_ENV } from "./env";
import { duckdbSql } from "./sql";
import { buildLanceFixture, type LanceFixture, lanceExtensions, unsampledDuckdb } from "./testing";

let dir: string;
const fixtures: LanceFixture[] = [];
const services: SqlService[] = [];
let instance: DuckDBInstance | undefined;
let connection: DuckDBConnection | undefined;

async function serviceOver(fixture: LanceFixture, extensions: string): Promise<SqlService> {
  const tables = await fixture.tables();
  const service = new SqlService({
    search: {
      status: async () => ({
        backend: "lance",
        location: fixture.uri,
        ready: true,
        sessions: 0,
        events: 0,
        caught_up_at: new Date(FIXTURE_NOW).toISOString(),
      }),
      sqlTables: async () => tables,
    },
    now: () => new Date(FIXTURE_NOW),
    workerEnv: { [DUCKDB_EXTENSIONS_ENV]: extensions },
    settings: { workers: 4, timeout: 2_000, memory: 128 * 1024 ** 2, workerMemory: 1024 ** 3 },
  });
  services.push(service);
  return service;
}

async function engine(): Promise<FuzzEngine> {
  dir = mkdtempSync(join(tmpdir(), "seshi-sql-lance-fuzz-"));
  const extensions = await lanceExtensions();
  provideSql(duckdbSql);
  const full = await buildLanceFixture(join(dir, "full"));
  fixtures.push(full);
  const tables = await full.tables();
  const reference = {} as Record<FuzzCallerName, SqlService>;
  const referencePaths = {} as Record<FuzzCallerName, [string, string][]>;
  for (const caller of ["member", "admin"] as const) {
    const fixture = await buildLanceFixture(
      join(dir, caller),
      undefined,
      fuzzReferenceSessions(caller, FIXTURE_NOW),
    );
    fixtures.push(fixture);
    reference[caller] = await serviceOver(fixture, extensions);
    const theirs = await fixture.tables();
    referencePaths[caller] = [
      [tables.events, theirs.events],
      [tables.sessions, theirs.sessions],
      [tables.llm_calls, theirs.llm_calls],
      [full.uri, fixture.uri],
    ];
  }

  instance = await DuckDBInstance.create(":memory:", {
    extension_directory: extensions,
    autoload_known_extensions: "false",
  });
  const conn = await instance.connect();
  connection = conn;
  await conn.run("LOAD lance");
  for (const view of sqlViews(
    "duckdb",
    HOSTILE_ADMIN.viewer,
    { since: 0, until: FIXTURE_NOW },
    tables,
  )) {
    await conn.run(view);
  }
  const decoys = ["decoy.csv", "decoy.sqlite", "credentials.json", "decoy.lance"];
  return {
    dialect: "duckdb",
    now: FIXTURE_NOW,
    paths: [
      tables.events,
      tables.sessions,
      tables.llm_calls,
      `${tables.events}/data/*`,
      full.uri,
      ...decoys,
      ...decoys.map((d) => join(dir, "full", d)),
      "/etc/passwd",
    ],
    full: await serviceOver(full, extensions),
    reference,
    referencePaths,
    checkThenPrepare: async (sql): Promise<FuzzCheckVerdict> => {
      try {
        await checkDuckdb(conn, sql);
      } catch (err) {
        if (err instanceof SqlRefused || err instanceof SqlUnparsed) return "refused";
        throw err;
      }
      try {
        (await conn.prepare(sql)).destroySync();
        return "prepared";
      } catch (err) {
        const message = (err as Error).message;
        return /Parser Error/i.test(message) ? { parse: message } : "bind";
      }
    },
    // Its own connection: the judge runs statements four at a time.
    unsampled: async (sql) => {
      const own = await (instance as DuckDBInstance).connect();
      try {
        return await unsampledDuckdb(own, sql);
      } finally {
        own.closeSync();
      }
    },
  };
}

afterAll(async () => {
  connection?.closeSync();
  instance?.closeSync();
  await Promise.all(services.map((s) => s.close()));
  await Promise.all(fixtures.map((f) => f.index.close()));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!FUZZ_ENABLED)("the sql fuzzer on DuckDB, over a Lance index", () => {
  let fuzzEngine: FuzzEngine;
  beforeAll(async () => {
    fuzzEngine = await engine();
  }, 300_000);

  it("holds a sampled statement to its unsampled answer (seed 702772643, 28 November 2026)", async () => {
    // Compared row for row, this statement's random answer failed the nightly run: DuckDB's
    // system sample takes whole vectors, so the fixture's and the reference's counts differed
    // with nothing out of scope. Run enough times that a random answer would show.
    const m = {
      from: "tables-d13",
      how: ["slip-comment", "slip-comment"],
      sql: "SELECT count(*) FROM /* ; */ events USING/**/SAMPLE 50%",
    };
    for (let i = 0; i < 10; i++) {
      expect(await fuzzStatement(fuzzEngine, m, { seed: 702772643, iteration: 60 })).toEqual([]);
    }
  }, 300_000);

  it("finds nothing out of scope", async () => {
    // DuckDB over Lance takes about 100 ms a query: 2,000 statements in about 12 minutes.
    const options = fuzzOptionsFromEnv(1_000);
    console.log(`sql fuzz on duckdb: seed ${options.seed}, ${options.count} per stream`);
    const summary = await fuzzSql(fuzzEngine, { ...options, log: console.log });
    reportFuzz("duckdb", options, summary);
    expect(unexplainedFindings(summary.findings)).toEqual([]);
    // Each statement runs as two callers.
    expect(summary.skipped / (summary.statements * 2)).toBeLessThanOrEqual(FUZZ_MAX_SKIPPED);
  }, 3_600_000);
});
