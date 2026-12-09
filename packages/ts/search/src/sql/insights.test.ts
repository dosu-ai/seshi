import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFixture, FIXTURE_NOW } from "./fixture";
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
      "c.started_at >= datetime('now', '-30 days')",
    );
    expect(insightSql("duckdb", "models", { days: 30 })).toContain(
      "c.started_at >= now() - INTERVAL 30 DAY",
    );
  });
});
