/** The statements behind `seshi explore`'s Insights page: spend, tokens and sessions over a
 * window, each one read-only SELECT over the `sql` views, written once per dialect. The page shows
 * each statement beside its panel, so it is kept short enough to read and paste into `seshi sql`.
 * Filter values come from the page, so they are written as string literals here, never spliced. */

import type { SqlDialect } from "@seshi/model";
import { sqlString } from "./views";

export const INSIGHT_PANELS = ["totals", "daily", "models", "sessions", "repos", "facets"] as const;
export type InsightPanel = (typeof INSIGHT_PANELS)[number];

export interface InsightFilter {
  /** Calls started in the last `days` days; sessions overlapping them (the request's `since`). */
  days: number;
  /** Only sessions of this agent (the `sessions` view's `agent`). */
  agent?: string;
  /** Only sessions in this repository (`repo`). */
  repo?: string;
}

/** The longest filter value written into a statement: an agent or a normalized remote. */
const MAX_VALUE = 512;

/** Throws `RangeError` for a window outside 1 to 400 days, or an agent or repository that is
 * empty, too long or holds a control character. */
export function checkInsightFilter(filter: InsightFilter): void {
  if (!Number.isInteger(filter.days) || filter.days < 1 || filter.days > 400) {
    throw new RangeError("days is a whole number from 1 to 400");
  }
  for (const value of [filter.agent, filter.repo]) {
    if (value === undefined) continue;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters
    if (value.length === 0 || value.length > MAX_VALUE || /[\0-\x1f\x7f]/.test(value)) {
      throw new RangeError("an agent or repository filter is empty, too long or holds a control");
    }
  }
}

/** `s`'s conditions: the agent and repository asked for. */
function sessionWhere(filter: InsightFilter): string[] {
  return [
    ...(filter.agent !== undefined ? [`s.agent = ${sqlString(filter.agent)}`] : []),
    ...(filter.repo !== undefined ? [`s.repo = ${sqlString(filter.repo)}`] : []),
  ];
}

/** When a call started: its own time, else its session's. Some sources record none for a call
 * (Claude Code's transcripts time the lines, not the calls), and those calls still count. */
const CALLED_AT = "coalesce(c.started_at, c.ended_at, s.started_at, s.updated_at)";

/** Calls in the window, of the sessions asked for. */
function callsFrom(dialect: SqlDialect, filter: InsightFilter): string {
  const since =
    dialect === "sqlite"
      ? `${CALLED_AT} >= datetime('now', '-${filter.days} days')`
      : `${CALLED_AT} >= now() - INTERVAL ${filter.days} DAY`;
  return [
    "FROM llm_calls c JOIN sessions s USING (owner, archive_id)",
    `WHERE ${[since, ...sessionWhere(filter)].join(" AND ")}`,
  ].join("\n");
}

/** A call's tokens: its total, else input and output (some sources record no total). */
const TOKENS =
  "coalesce(c.total_tokens, coalesce(c.input_tokens, 0) + coalesce(c.output_tokens, 0))";
const UNPRICED = "sum(CASE WHEN c.cost_usd IS NULL THEN 1 ELSE 0 END)";

/** The statement behind `panel`, in `dialect`, for `filter`. */
export function insightSql(
  dialect: SqlDialect,
  panel: InsightPanel,
  filter: InsightFilter,
): string {
  checkInsightFilter(filter);
  const from = callsFrom(dialect, filter);
  const day =
    dialect === "sqlite" ? `substr(${CALLED_AT}, 1, 10)` : `strftime(${CALLED_AT}, '%Y-%m-%d')`;
  switch (panel) {
    case "totals":
      return [
        `SELECT count(*) AS calls, sum(c.cost_usd) AS usd, coalesce(sum(${TOKENS}), 0) AS tokens,`,
        `  coalesce(${UNPRICED}, 0) AS unpriced,`,
        "  count(DISTINCT c.owner || '/' || c.archive_id) AS sessions",
        from,
      ].join("\n");
    case "daily":
      return [
        `SELECT ${day} AS day, c.model, sum(c.cost_usd) AS usd, count(*) AS calls`,
        from,
        // Newest first: an answer cut at its row limit loses the oldest days.
        "GROUP BY 1, 2 ORDER BY 1 DESC, 2",
      ].join("\n");
    case "models":
      return [
        `SELECT c.model, count(*) AS calls, sum(${TOKENS}) AS tokens, sum(c.cost_usd) AS usd,`,
        `  ${UNPRICED} AS unpriced`,
        from,
        "GROUP BY 1 ORDER BY usd DESC NULLS LAST, calls DESC, 1 LIMIT 20",
      ].join("\n");
    case "sessions":
      return [
        "SELECT s.owner, s.agent, s.session_id, s.repo, min(s.started_at) AS started_at,",
        `  count(*) AS calls, sum(${TOKENS}) AS tokens, sum(c.cost_usd) AS usd`,
        from,
        "GROUP BY c.owner, c.archive_id, s.owner, s.agent, s.session_id, s.repo",
        "ORDER BY usd DESC NULLS LAST, tokens DESC, 1, 3 LIMIT 10",
      ].join("\n");
    case "repos":
      return [
        "SELECT s.repo, count(DISTINCT c.owner || '/' || c.archive_id) AS sessions,",
        `  count(*) AS calls, sum(${TOKENS}) AS tokens, sum(c.cost_usd) AS usd`,
        from,
        "GROUP BY 1 ORDER BY usd DESC NULLS LAST, calls DESC, tokens DESC, 1 LIMIT 10",
      ].join("\n");
    case "facets":
      // Every agent and repository in the window, unfiltered: what the page's filters offer.
      return [
        "SELECT s.agent, s.repo, count(*) AS sessions FROM sessions s",
        "GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2 LIMIT 500",
      ].join("\n");
  }
}
