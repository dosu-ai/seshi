/** The Insights page's data: each panel is one `insightSql` statement, run through the backend's
 * own `sql` (the server's `POST /v1/sql`, or a serverless laptop's index), with what the caller
 * may read. Nothing is stored or cached: every load asks again. */

import type { SqlRequest, SqlResult, SqlSchema } from "@seshi/model";
import { INSIGHT_PANELS, type InsightFilter, insightSql } from "@seshi/search";
import { failureOf } from "../doctor/deps";
import type { InsightPanelView, InsightsView } from "./types";

/** What the page reads through: the `Backend`'s `sql` side. */
export interface InsightsSource {
  where: string;
  sql(request: SqlRequest): Promise<SqlResult>;
  sqlSchema(): Promise<SqlSchema>;
}

/** The most rows a panel asks for (`sql`'s own limit). The daily panel asks newest first, so a
 * window with more day and model pairs loses its oldest days. */
const MAX_ROWS = 1000;

/** `value` as one POSIX shell word: single-quoted, so nothing in it is expanded. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const messageOf = (err: unknown) => failureOf(err).message;

export class InsightsApi {
  private dialect: SqlSchema["dialect"] | undefined;

  constructor(
    private readonly source: InsightsSource | undefined,
    private readonly options: { sourceError?: string; includePrivate?: boolean } = {},
  ) {}

  async insights(filter: InsightFilter): Promise<InsightsView> {
    const view: InsightsView = {
      days: filter.days,
      ...(filter.agent !== undefined ? { agent: filter.agent } : {}),
      ...(filter.repo !== undefined ? { repo: filter.repo } : {}),
      where: this.source?.where ?? "nowhere",
      panels: {},
    };
    if (!this.source) {
      view.error = this.options.sourceError ?? "no server or bucket is configured";
      return view;
    }
    try {
      this.dialect ??= (await this.source.sqlSchema()).dialect;
    } catch (err) {
      view.error = messageOf(err);
      return view;
    }
    view.dialect = this.dialect;
    // One at a time: a serverless laptop catches its index up before each statement.
    for (const panel of INSIGHT_PANELS) {
      const sql = insightSql(this.dialect, panel, filter);
      const flags = `--since ${filter.days}d${this.options.includePrivate ? " --include-private" : ""}`;
      const shown: InsightPanelView = { sql, command: `seshi sql ${flags} ${shellQuote(sql)}` };
      try {
        const result = await this.source.sql({
          sql,
          since: `${filter.days}d`,
          max_rows: MAX_ROWS,
        });
        shown.columns = result.columns.map((c) => c.name);
        shown.rows = result.rows;
        if (result.truncated) shown.truncated = true;
        view.as ??= result.scope.as;
        view.role ??= result.scope.role;
        if (result.index.updated_at) view.index_updated_at ??= result.index.updated_at;
      } catch (err) {
        shown.error = messageOf(err);
      }
      view.panels[panel] = shown;
    }
    return view;
  }
}
