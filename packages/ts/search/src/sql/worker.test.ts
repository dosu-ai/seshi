import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provideSql, sqlBackend } from "../backends";
import { LOCAL_VIEWER } from "../viewer";
import { buildFixture, FIXTURE_NOW } from "./fixture";
import { SQL_ENGINE_ENV } from "./protocol";
import { sqlViews } from "./views";
import { handleLine, runSqliteQuery, runSqlWorker } from "./worker";

let dir: string;
let index: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "seshi-sql-worker-"));
  index = await buildFixture(dir);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("a worker's query (runSqliteQuery)", () => {
  it("counts max_bytes in UTF-8 bytes, so wide characters cut sooner", () => {
    // 100 rows of 1,000 CJK characters: about 3,000 bytes each in UTF-8, 1,000 UTF-16 units.
    const sql =
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100) " +
      "SELECT replace(printf('%1000s', ''), ' ', '界') AS wide FROM n";
    const answer = runSqliteQuery({
      id: "q1",
      engine: "sqlite",
      setup: {
        file: index,
        views: sqlViews("sqlite", LOCAL_VIEWER, { since: 0, until: FIXTURE_NOW }),
      },
      sql,
      limits: { timeout_ms: 5_000, max_rows: 1_000, max_bytes: 10_000 },
    });
    if (!answer.ok) throw new Error(answer.error.message);
    expect(answer.truncated_by).toBe("bytes");
    expect(answer.rows).toHaveLength(3);
    expect(Buffer.byteLength(JSON.stringify(answer.rows), "utf8")).toBeLessThanOrEqual(10_000);
  });
});

describe("a worker's request (handleLine)", () => {
  it("answers a DuckDB request unavailable in a build without DuckDB, and a stray line internal", async () => {
    const duckdb = await handleLine(
      JSON.stringify({
        id: "q2",
        engine: "duckdb",
        setup: { tables: {}, views: [] },
        sql: "SELECT 1",
        limits: { timeout_ms: 1_000, max_rows: 1, max_bytes: 1_000 },
      }),
    );
    expect(duckdb).toMatchObject({ id: "q2", ok: false, error: { kind: "unavailable" } });
    expect(await handleLine("{")).toMatchObject({ ok: false, error: { kind: "internal" } });
    expect(await handleLine('{"id":"q3","engine":"postgres"}')).toMatchObject({
      id: "q3",
      ok: false,
      error: { kind: "internal" },
    });
  });
});

describe("a DuckDB worker's loop (runSqlWorker)", () => {
  it("takes requests as they come, answers each when it is done, and passes on cancels", async () => {
    const before = sqlBackend();
    const cancelled: string[] = [];
    provideSql({
      script: "",
      warm: async () => undefined,
      run: (request) =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                id: request.id,
                ok: true,
                columns: [],
                rows: [[request.sql]],
                truncated_by: null,
                elapsed_ms: 0,
              }),
            Number(request.sql),
          ),
        ),
      cancel: (id) => cancelled.push(id),
    });
    try {
      const line = (id: string, sql: string) =>
        `${JSON.stringify({ id, engine: "duckdb", setup: { tables: {}, views: [] }, sql, limits: {} })}\n`;
      async function* input() {
        yield line("slow", "300");
        yield line("quick", "10");
        yield '{"cancel":"slow"}\n';
      }
      const written: string[] = [];
      await runSqlWorker(input(), (l) => written.push(l), { [SQL_ENGINE_ENV]: "duckdb" });
      const said = written.map((l) => JSON.parse(l) as { id?: string; ready?: boolean });
      expect(said.map((m) => m.ready ?? m.id)).toEqual([true, "quick", "slow"]);
      expect(cancelled).toEqual(["slow"]);
    } finally {
      if (before !== undefined) provideSql(before);
    }
  });
});
