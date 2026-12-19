/** The Insights statements in DuckDB's dialect: each passes the statement check and gives the
 * fixture's answer over tables shaped as the `sql` views, in memory (no Lance extension needed). */

import { type DuckDBConnection, DuckDBInstance, type DuckDBType } from "@duckdb/node-api";
import { INSIGHT_PANELS, type InsightFilter, insightSql, sqlString } from "@seshi/search";
import {
  callsOf,
  comparableRows,
  DAY,
  FIXTURE_NOW,
  FIXTURE_SESSIONS,
  insightAnswer,
} from "@seshi/search/sql-testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkDuckdb } from "./check-duckdb";
import { jsonValue } from "./engine";

let instance: DuckDBInstance;
let connection: DuckDBConnection;

const literal = (v: string | number | null | undefined) =>
  v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : sqlString(v);
const time = (ms: number) => `epoch_ms(${ms})::TIMESTAMPTZ`;

beforeAll(async () => {
  instance = await DuckDBInstance.create(":memory:");
  connection = await instance.connect();
  await connection.run("SET TimeZone = 'UTC'");
  await connection.run(
    "CREATE TABLE sessions (owner VARCHAR, archive_id VARCHAR, agent VARCHAR, session_id VARCHAR, repo VARCHAR, started_at TIMESTAMPTZ, updated_at TIMESTAMPTZ)",
  );
  await connection.run(
    "CREATE TABLE llm_calls (owner VARCHAR, archive_id VARCHAR, model VARCHAR, started_at TIMESTAMPTZ, ended_at TIMESTAMPTZ, input_tokens BIGINT, output_tokens BIGINT, total_tokens BIGINT, cost_usd DOUBLE)",
  );
  // What the views show an admin over 30 days: sessions not removed, overlapping the window.
  for (const [i, s] of FIXTURE_SESSIONS.entries()) {
    if (s.removed || s.started <= FIXTURE_NOW - 30 * DAY) continue;
    const n = i + 1;
    await connection.run(
      `INSERT INTO sessions VALUES (${[s.owner, s.archive, "claude-code", `s${n}`, s.repo].map(literal).join(", ")}, ${time(s.started)}, ${time(s.started + 3_600_000)})`,
    );
    for (const c of callsOf(s, n)) {
      await connection.run(
        `INSERT INTO llm_calls VALUES (${[s.owner, s.archive, c.model].map(literal).join(", ")}, ${time(c.started_at as number)}, ${time(c.ended_at as number)}, ${[c.input_tokens, c.output_tokens, c.total_tokens].map(literal).join(", ")}, NULL)`,
      );
    }
  }
});

afterAll(() => {
  connection?.closeSync();
  instance?.closeSync();
});

async function rows(sql: string): Promise<{ names: string[]; rows: unknown[][] }> {
  await checkDuckdb(connection, sql);
  const reader = await connection.runAndReadAll(sql);
  const types = reader.columnTypes();
  return {
    names: reader.columnNames(),
    rows: reader
      .getRowsJson()
      .map((row) => row.map((v, i) => jsonValue(v, types[i] as DuckDBType))),
  };
}

async function expectPanel(panel: (typeof INSIGHT_PANELS)[number], filter: InsightFilter) {
  const got = await rows(insightSql("duckdb", panel, filter));
  expect(comparableRows(panel, got.names, got.rows)).toEqual(insightAnswer(panel, filter));
}

describe("insightSql on DuckDB", () => {
  for (const panel of INSIGHT_PANELS) {
    it(`passes the check and answers ${panel} over 30 days`, async () => {
      await expectPanel(panel, { days: 30 });
    });
  }

  it("keeps only the agent and repository asked for", async () => {
    for (const panel of INSIGHT_PANELS) {
      await expectPanel(panel, { days: 30, agent: "claude-code", repo: "github.com/acme/app" });
    }
    await expectPanel("totals", { days: 30, agent: "codex" });
  });
});

describe("a call that records no time", () => {
  it("counts in its session's window and on its session's day", async () => {
    const db = await (await DuckDBInstance.create(":memory:")).connect();
    await db.run("SET TimeZone = 'UTC'");
    await db.run(
      "CREATE TABLE sessions (owner VARCHAR, archive_id VARCHAR, agent VARCHAR, session_id VARCHAR, repo VARCHAR, started_at TIMESTAMPTZ, updated_at TIMESTAMPTZ)",
    );
    await db.run(
      "CREATE TABLE llm_calls (owner VARCHAR, archive_id VARCHAR, model VARCHAR, started_at TIMESTAMPTZ, ended_at TIMESTAMPTZ, input_tokens BIGINT, output_tokens BIGINT, total_tokens BIGINT, cost_usd DOUBLE)",
    );
    const started = FIXTURE_NOW - 2 * DAY;
    await db.run(
      `INSERT INTO sessions VALUES ('alice', 'a', 'claude-code', 's1', 'github.com/acme/app', ${time(started)}, ${time(started)})`,
    );
    await db.run(
      "INSERT INTO llm_calls VALUES ('alice', 'a', 'claude-opus-5-5', NULL, NULL, 10, 1, 11, 0.5)",
    );
    const read = async (sql: string) => {
      const reader = await db.runAndReadAll(sql);
      const types = reader.columnTypes();
      return reader
        .getRowsJson()
        .map((row) => row.map((v, i) => jsonValue(v, types[i] as DuckDBType)));
    };
    expect(await read(insightSql("duckdb", "totals", { days: 30 }))).toEqual([[1, 0.5, 11, 0, 1]]);
    expect(await read(insightSql("duckdb", "daily", { days: 30 }))).toEqual([
      [new Date(started).toISOString().slice(0, 10), "claude-opus-5-5", 0.5, 1],
    ]);
    db.closeSync();
  });
});

describe("a call that records only when it ended", () => {
  it("counts on its own day, even when its session started before the window", async () => {
    const db = await (await DuckDBInstance.create(":memory:")).connect();
    await db.run("SET TimeZone = 'UTC'");
    await db.run(
      "CREATE TABLE sessions (owner VARCHAR, archive_id VARCHAR, agent VARCHAR, session_id VARCHAR, repo VARCHAR, started_at TIMESTAMPTZ, updated_at TIMESTAMPTZ)",
    );
    await db.run(
      "CREATE TABLE llm_calls (owner VARCHAR, archive_id VARCHAR, model VARCHAR, started_at TIMESTAMPTZ, ended_at TIMESTAMPTZ, input_tokens BIGINT, output_tokens BIGINT, total_tokens BIGINT, cost_usd DOUBLE)",
    );
    // A Claude Code session opened 31 days ago that made a call 2 days ago.
    const started = Date.now() - 31 * DAY;
    const ended = Date.now() - 2 * DAY;
    await db.run(
      `INSERT INTO sessions VALUES ('alice', 'a', 'claude-code', 's1', 'github.com/acme/app', ${time(started)}, ${time(ended)})`,
    );
    await db.run(
      `INSERT INTO llm_calls VALUES ('alice', 'a', 'claude-opus-5-5', NULL, ${time(ended)}, 10, 1, 11, 0.5)`,
    );
    const read = async (sql: string) => {
      const reader = await db.runAndReadAll(sql);
      const types = reader.columnTypes();
      return reader
        .getRowsJson()
        .map((row) => row.map((v, i) => jsonValue(v, types[i] as DuckDBType)));
    };
    expect(await read(insightSql("duckdb", "daily", { days: 30 }))).toEqual([
      [new Date(ended).toISOString().slice(0, 10), "claude-opus-5-5", 0.5, 1],
    ]);
    db.closeSync();
  });
});
