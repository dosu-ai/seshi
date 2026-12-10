/** The Insights statements' answers on the `sql` fixture, worked out without SQL, which both
 * engines must give (`insightSql` in each dialect). Not product code. */

import type { SqlDialect } from "@seshi/model";
import { expect } from "vitest";
import { callsOf, DAY, FIXTURE_NOW, FIXTURE_SESSIONS, type FixtureSession } from "./fixture";
import { type InsightFilter, type InsightPanel, insightSql } from "./insights";
import type { SqlCaller, SqlService } from "./service";

/** The sessions an admin sees in the window that `filter` keeps, with their fixture number. */
function kept(filter: InsightFilter): { s: FixtureSession; n: number }[] {
  return FIXTURE_SESSIONS.map((s, i) => ({ s, n: i + 1 })).filter(
    ({ s }) =>
      !s.removed &&
      s.started > FIXTURE_NOW - filter.days * DAY &&
      (filter.repo === undefined || s.repo === filter.repo) &&
      (filter.agent === undefined || filter.agent === "claude-code"),
  );
}

const tokensOf = (s: FixtureSession, n: number) =>
  callsOf(s, n).reduce((sum, c) => sum + (c.total_tokens ?? 0), 0);

/** `panel`'s rows for an admin, as `insightSql` orders them. The fixture prices no call, so every
 * `usd` is NULL and every call unpriced. */
export function insightAnswer(panel: InsightPanel, filter: InsightFilter): unknown[][] {
  const sessions = kept(filter);
  const since = FIXTURE_NOW - filter.days * DAY;
  const calls = sessions.flatMap(({ s, n }) =>
    callsOf(s, n)
      .filter((c) => (c.started_at as number) >= since)
      .map((c) => ({ s, c })),
  );
  const tokens = calls.reduce((sum, { c }) => sum + (c.total_tokens ?? 0), 0);
  switch (panel) {
    case "totals":
      return [[calls.length, null, tokens, calls.length, sessions.length]];
    case "daily": {
      const by = new Map<string, number>();
      for (const { c } of calls) {
        const key = `${new Date(c.started_at as number).toISOString().slice(0, 10)}\t${c.model}`;
        by.set(key, (by.get(key) ?? 0) + 1);
      }
      // Day newest first, then model.
      return [...by]
        .map(([key, n]) => ({ day: key.slice(0, 10), model: key.slice(11), n }))
        .sort((a, b) => b.day.localeCompare(a.day) || a.model.localeCompare(b.model))
        .map(({ day, model, n }) => [day, model, null, n]);
    }
    case "models": {
      const by = new Map<string, { calls: number; tokens: number }>();
      for (const { c } of calls) {
        const seen = by.get(c.model as string) ?? { calls: 0, tokens: 0 };
        seen.calls++;
        seen.tokens += c.total_tokens ?? 0;
        by.set(c.model as string, seen);
      }
      return [...by]
        .sort(([a, x], [b, y]) => y.calls - x.calls || (a < b ? -1 : 1))
        .map(([model, v]) => [model, v.calls, v.tokens, null, v.calls]);
    }
    case "sessions":
      return sessions
        .map(({ s, n }) => ({ s, n, tokens: tokensOf(s, n) }))
        .sort((a, b) => b.tokens - a.tokens || (a.s.owner < b.s.owner ? -1 : 1))
        .slice(0, 10)
        .map(({ s, n, tokens: t }) => [s.owner, "claude-code", `s${n}`, s.repo, 2, t, null]);
    case "repos": {
      const by = new Map<string, { sessions: number; calls: number; tokens: number }>();
      for (const { s, n } of sessions) {
        const seen = by.get(s.repo) ?? { sessions: 0, calls: 0, tokens: 0 };
        seen.sessions++;
        seen.calls += callsOf(s, n).length;
        seen.tokens += tokensOf(s, n);
        by.set(s.repo, seen);
      }
      return [...by]
        .sort(([a, x], [b, y]) => y.calls - x.calls || y.tokens - x.tokens || (a < b ? -1 : 1))
        .map(([repo, v]) => [repo, v.sessions, v.calls, v.tokens, null]);
    }
    case "facets": {
      // Unfiltered by agent and repository, as the page's filters need every choice.
      const by = new Map<string, number>();
      for (const { s } of kept({ days: filter.days })) by.set(s.repo, (by.get(s.repo) ?? 0) + 1);
      return [...by]
        .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
        .map(([repo, n]) => ["claude-code", repo, n]);
    }
  }
}

/** `rows` as `insightAnswer` gives them: the sessions panel's `started_at` (a time, typed by
 * dialect) is checked to be there, then left out. */
export function comparableRows(
  panel: InsightPanel,
  names: string[],
  rows: unknown[][],
): unknown[][] {
  if (panel !== "sessions") return rows;
  expect(names).toEqual([
    "owner",
    "agent",
    "session_id",
    "repo",
    "started_at",
    "calls",
    "tokens",
    "usd",
  ]);
  for (const row of rows) expect(row[4]).toBeTruthy();
  return rows.map((row) => [...row.slice(0, 4), ...row.slice(5)]);
}

/** Run `panel` in `dialect` as an admin and expect the fixture's answer. */
export async function expectInsight(
  service: SqlService,
  caller: SqlCaller,
  dialect: SqlDialect,
  panel: InsightPanel,
  filter: InsightFilter,
): Promise<void> {
  const result = await service.query(caller, {
    sql: insightSql(dialect, panel, filter),
    since: `${filter.days}d`,
  });
  const names = result.columns.map((c) => c.name);
  expect(comparableRows(panel, names, result.rows)).toEqual(insightAnswer(panel, filter));
}
