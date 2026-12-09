import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SqliteIndex } from "../sqlite";
import { buildFixture, callsOf, FIXTURE_NOW, FIXTURE_SESSIONS, fixtureSession } from "./fixture";
import { HOSTILE_ADMIN } from "./hostile";
import { INSIGHT_PANELS, insightSql } from "./insights";
import { expectInsight } from "./insights-conformance";
import { SqlService } from "./service";

let dir: string;
let service: SqlService;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "seshi-sql-insights-"));
  const path = await buildFixture(dir);
  service = new SqlService({
    search: {
      status: async () => ({
        backend: "sqlite",
        location: path,
        ready: true,
        sessions: 0,
        events: 0,
      }),
    },
    now: () => new Date(FIXTURE_NOW),
    settings: { workers: 1 },
  });
});

afterAll(async () => {
  await service.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("insightSql on SQLite", () => {
  for (const panel of INSIGHT_PANELS) {
    it(`answers ${panel} over 30 days`, async () => {
      await expectInsight(service, HOSTILE_ADMIN, "sqlite", panel, { days: 30 });
    });
  }

  it("keeps only the agent and repository asked for", async () => {
    const filter = { days: 30, agent: "claude-code", repo: "github.com/acme/app" };
    for (const panel of INSIGHT_PANELS) {
      await expectInsight(service, HOSTILE_ADMIN, "sqlite", panel, filter);
    }
    await expectInsight(service, HOSTILE_ADMIN, "sqlite", "totals", { days: 30, agent: "codex" });
  });

  it("leaves out sessions before a shorter window", async () => {
    await expectInsight(service, HOSTILE_ADMIN, "sqlite", "totals", { days: 7 });
    await expectInsight(service, HOSTILE_ADMIN, "sqlite", "repos", { days: 7 });
  });
});

describe("insightSql", () => {
  it("writes a filter value as a literal, quotes doubled", () => {
    const sql = insightSql("sqlite", "totals", { days: 7, repo: "x' OR '1'='1" });
    expect(sql).toContain("s.repo = 'x'' OR ''1''=''1'");
  });

  it("refuses a window outside 1 to 400 days and a value with a control character", () => {
    expect(() => insightSql("duckdb", "daily", { days: 0 })).toThrow(RangeError);
    expect(() => insightSql("duckdb", "daily", { days: 401 })).toThrow(RangeError);
    expect(() => insightSql("duckdb", "daily", { days: 1.5 })).toThrow(RangeError);
    expect(() => insightSql("sqlite", "daily", { days: 7, agent: "a\nb" })).toThrow(RangeError);
    expect(() => insightSql("sqlite", "daily", { days: 7, repo: "" })).toThrow(RangeError);
  });

  it("asks each dialect for its own window", () => {
    expect(insightSql("sqlite", "models", { days: 30 })).toContain(
      "coalesce(c.started_at, c.ended_at, s.started_at, s.updated_at) >= datetime('now', '-30 days')",
    );
    expect(insightSql("duckdb", "models", { days: 30 })).toContain(
      "coalesce(c.started_at, c.ended_at, s.started_at, s.updated_at) >= now() - INTERVAL 30 DAY",
    );
  });
});

describe("a call that records no time", () => {
  it("counts in its session's window and on its session's day", async () => {
    // Calls captured from a Claude Code transcript before it timed them have no time at all.
    const path = join(dir, "untimed.sqlite");
    const index = new SqliteIndex({ path, deployment: "fixture", events: ["user"] });
    const s = FIXTURE_SESSIONS[0] as (typeof FIXTURE_SESSIONS)[number];
    index.apply({
      session: fixtureSession(s, 1),
      events: [],
      llm_calls: callsOf(s, 1).map(({ started_at: _at, ended_at: _end, ...call }) => call),
      replace: true,
    });
    await index.passDone(await index.generation(), new Date(FIXTURE_NOW).toISOString());
    await index.close();
    const untimed = new SqlService({
      search: {
        status: async () => ({
          backend: "sqlite",
          location: path,
          ready: true,
          sessions: 0,
          events: 0,
        }),
      },
      now: () => new Date(FIXTURE_NOW),
      settings: { workers: 1 },
    });
    try {
      const ask = (panel: "totals" | "daily") =>
        untimed.query(HOSTILE_ADMIN, {
          sql: insightSql("sqlite", panel, { days: 30 }),
          since: "30d",
        });
      expect((await ask("totals")).rows).toEqual([[2, null, 220, 2, 1]]);
      const day = new Date(s.started).toISOString().slice(0, 10);
      expect((await ask("daily")).rows).toEqual([
        [day, "claude-haiku-5-5", null, 1],
        [day, "claude-opus-5-5", null, 1],
      ]);
    } finally {
      await untimed.close();
    }
  });
});
