/** The Insights page's API: every panel run through a real `sql` service over the fixture index,
 * each answer beside its statement; a panel's failure kept to that panel; no backend said once;
 * and the route's checks (token, window, filters). */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqlRequest } from "@seshi/model";
import { INSIGHT_PANELS, insightSql, SqlService } from "@seshi/search";
import { buildFixture, FIXTURE_NOW, HOSTILE_ADMIN, insightAnswer } from "@seshi/search/sql-testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Assets } from "./assets";
import { InsightsApi, type InsightsSource } from "./insights";
import { exploreHandler, TOKEN_HEADER } from "./server";

let dir: string;
let service: SqlService;
let source: InsightsSource;
const asked: SqlRequest[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "seshi-explore-insights-"));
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
  source = {
    where: "bucket file:///fixture",
    sql: (request) => {
      asked.push(request);
      return service.query(HOSTILE_ADMIN, request);
    },
    sqlSchema: () => service.schema(HOSTILE_ADMIN),
  };
});

afterAll(async () => {
  await service.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("InsightsApi", () => {
  it("runs every panel in the index's dialect over the window, beside its statement", async () => {
    asked.length = 0;
    const view = await new InsightsApi(source).insights({ days: 30 });
    expect(view.error).toBeUndefined();
    expect(view.where).toBe("bucket file:///fixture");
    expect(view.as).toBe("ops");
    expect(Object.keys(view.panels)).toEqual([...INSIGHT_PANELS]);
    for (const panel of INSIGHT_PANELS) {
      const shown = view.panels[panel];
      expect(shown?.sql).toBe(insightSql("sqlite", panel, { days: 30 }));
      expect(shown?.error).toBeUndefined();
    }
    expect(view.panels.totals?.rows).toEqual(insightAnswer("totals", { days: 30 }));
    expect(view.panels.repos?.rows).toEqual(insightAnswer("repos", { days: 30 }));
    expect(asked.every((r) => r.since === "30d" && r.max_rows === 1000)).toBe(true);
  });

  it("gives each panel as a seshi sql command the shell cannot expand", async () => {
    const repo = "github.com/x/$(touch pwned)`id`\\'q";
    const view = await new InsightsApi(source, {
      includePrivate: true,
      server: "https://seshi.example",
    }).insights({ days: 7, repo });
    const command = view.panels.totals?.command ?? "";
    const flags = "seshi sql --since 7d --server 'https://seshi.example' --include-private ";
    expect(command.startsWith(flags)).toBe(true);
    // The shell reads the quoted word back as the statement, unexpanded.
    const run = Bun.spawnSync(["sh", "-c", `printf %s ${command.slice(flags.length)}`]);
    expect(run.stdout.toString()).toBe(view.panels.totals?.sql);
  });

  it("keeps at most two statements in flight, across overlapping loads", async () => {
    let inFlight = 0;
    let most = 0;
    const counted: InsightsSource = {
      ...source,
      sql: async (request) => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        try {
          return await source.sql(request);
        } finally {
          inFlight--;
        }
      },
    };
    const api = new InsightsApi(counted);
    const views = await Promise.all([api.insights({ days: 7 }), api.insights({ days: 30 })]);
    expect(most).toBe(2);
    for (const view of views) {
      expect(Object.values(view.panels).every((p) => p.error === undefined)).toBe(true);
    }
  });

  it("keeps a panel's failure to that panel", async () => {
    let n = 0;
    const flaky: InsightsSource = {
      ...source,
      sql: (request) =>
        ++n === 2 ? Promise.reject(new Error("the index is busy")) : source.sql(request),
    };
    const view = await new InsightsApi(flaky).insights({ days: 30 });
    expect(view.panels.daily?.error).toBe("the index is busy");
    expect(view.panels.daily?.sql).toContain("GROUP BY 1, 2");
    expect(view.panels.totals?.rows).toBeDefined();
    expect(view.panels.models?.rows).toBeDefined();
  });

  it("says why nothing can be asked: no backend, or no index", async () => {
    const none = await new InsightsApi(undefined, {
      sourceError: "no server is configured",
    }).insights({ days: 7 });
    expect(none).toEqual({
      days: 7,
      where: "nowhere",
      panels: {},
      error: "no server is configured",
    });
    const off: InsightsSource = {
      ...source,
      sqlSchema: () => Promise.reject(new Error("sql reads the search index, which is off")),
    };
    const view = await new InsightsApi(off).insights({ days: 7 });
    expect(view.error).toBe("sql reads the search index, which is off");
    expect(view.panels).toEqual({});
  });
});

describe("GET /api/insights", () => {
  const TOKEN = "t".repeat(43);
  const HOST = "127.0.0.1:4321";
  const ASSETS: Assets = { index: "<html></html>", files: new Map() };
  const filters: unknown[] = [];
  const serve = exploreHandler(
    {
      api: {
        list: () => {
          throw new Error("not asked");
        },
        detail: async () => undefined,
        records: async () => undefined,
      },
      insights: {
        insights: async (filter) => {
          filters.push(filter);
          return { days: filter.days, where: "here", panels: {} };
        },
      },
      assets: ASSETS,
      token: TOKEN,
    },
    () => 4321,
  );
  const get = (path: string, token = TOKEN) =>
    serve(new Request(`http://${HOST}${path}`, { headers: { host: HOST, [TOKEN_HEADER]: token } }));

  it("is not found when the server has no insights", async () => {
    const bare = exploreHandler(
      {
        api: {
          list: () => ({}) as never,
          detail: async () => undefined,
          records: async () => undefined,
        },
        assets: ASSETS,
        token: TOKEN,
      },
      () => 4321,
    );
    const response = await bare(
      new Request(`http://${HOST}/api/insights`, {
        headers: { host: HOST, [TOKEN_HEADER]: TOKEN },
      }),
    );
    expect(response.status).toBe(404);
  });

  it("needs the token", async () => {
    expect((await get("/api/insights", "wrong")).status).toBe(401);
  });

  it("takes a window of 7, 30 or 90 days (30 by default), an agent and a repository", async () => {
    filters.length = 0;
    expect((await get("/api/insights")).status).toBe(200);
    expect(
      (await get("/api/insights?days=7&agent=codex&repo=github.com%2Facme%2Fapp")).status,
    ).toBe(200);
    expect((await get("/api/insights?days=90&agent=&repo=")).status).toBe(200);
    expect(filters).toEqual([
      { days: 30 },
      { days: 7, agent: "codex", repo: "github.com/acme/app" },
      { days: 90 },
    ]);
  });

  it("refuses another window and a malformed filter (400)", async () => {
    for (const path of [
      "/api/insights?days=14",
      "/api/insights?days=abc",
      "/api/insights?agent=a%0Ab",
      `/api/insights?repo=${"r".repeat(513)}`,
    ]) {
      expect((await get(path)).status).toBe(400);
    }
  });
});
