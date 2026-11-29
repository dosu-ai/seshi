import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unsampledDuckdb } from "./testing";

let instance: DuckDBInstance;
let connection: DuckDBConnection;

beforeAll(async () => {
  instance = await DuckDBInstance.create(":memory:");
  connection = await instance.connect();
  await connection.run("CREATE TABLE events AS SELECT range AS seq FROM range(10000)");
});

afterAll(() => {
  connection?.closeSync();
  instance?.closeSync();
});

const count = async (sql: string) =>
  Number((await connection.runAndReadAll(sql)).getRows()[0]?.[0]);

describe("unsampledDuckdb", () => {
  it("makes every sample take all its rows, however it is written", async () => {
    for (const sql of [
      // The nightly run of 28 November 2026 (seed 702772643).
      "SELECT count(*) FROM /* ; */ events USING/**/SAMPLE 50%",
      "SELECT count(*) FROM events USING SAMPLE 10 ROWS",
      "SELECT count(*) FROM events USING SAMPLE 5% (bernoulli, 42)",
      "SELECT count(*) FROM events TABLESAMPLE reservoir(20 ROWS) REPEATABLE (7)",
      "SELECT count(*) FROM events e TABLESAMPLE bernoulli(1%)",
      "SELECT count(*) FROM (SELECT * FROM events USING SAMPLE 1%) x",
    ]) {
      const unsampled = await unsampledDuckdb(connection, sql);
      expect(unsampled, sql).toBeDefined();
      expect(await count(unsampled as string), `${sql} -> ${unsampled}`).toBe(10_000);
    }
  });

  it("leaves a statement that samples nothing alone", async () => {
    expect(await unsampledDuckdb(connection, "SELECT count(*) AS sample FROM events")).toBe(
      undefined,
    );
    expect(await unsampledDuckdb(connection, "SELECT FROM WHERE")).toBe(undefined);
  });
});
