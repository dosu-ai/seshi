/** The Insights page's data: each panel is one `insightSql` statement, run through the backend's
 * own `sql` (the server's `POST /v1/sql`, or a serverless laptop's index), with what the caller
 * may read. Nothing is stored or cached: every load asks again. */

import { shellWord } from "@seshi/capture";
import type { SqlDialect, SqlRequest, SqlResult, SqlSchema } from "@seshi/model";
import { INSIGHT_PANELS, type InsightFilter, insightSql, SQL_MAX_ROWS } from "@seshi/search";
import { failureOf } from "../doctor/deps";
import type { InsightPanelView, InsightsView } from "./types";

/** What the page reads through: the `Backend`'s `sql` side. */
export interface InsightsSource {
  where: string;
  sql(request: SqlRequest): Promise<SqlResult>;
  sqlSchema(): Promise<SqlSchema>;
}

/** Statements in flight at once, across loads: `sql` takes at most two from one caller and
 * refuses a third rather than queueing it. */
const SLOTS = 2;

const messageOf = (err: unknown) => failureOf(err).message;

export class InsightsApi {
  private dialect: SqlDialect | undefined;
  private free = SLOTS;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly source: InsightsSource | undefined,
    private readonly options: {
      sourceError?: string;
      includePrivate?: boolean;
      /** The server explore was opened with (`--server`), for the copied commands. */
      server?: string;
      commandPrefix?: string;
    } = {},
  ) {}

  /** Run `work` in one of the slots, waiting for one when an earlier load holds both. */
  private async slot<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }

  async insights(filter: InsightFilter): Promise<InsightsView> {
    const view: InsightsView = {
      days: filter.days,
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
    const dialect = this.dialect;
    const source = this.source;
    const flags = [
      `--since ${filter.days}d`,
      ...(this.options.server ? [`--server ${shellWord(this.options.server)}`] : []),
      ...(this.options.includePrivate ? ["--include-private"] : []),
    ].join(" ");
    const prefix = this.options.commandPrefix ?? "seshi sql";
    const run = async (panel: (typeof INSIGHT_PANELS)[number]) => {
      const sql = insightSql(dialect, panel, filter);
      const shown: InsightPanelView = { sql, command: `${prefix} ${flags} ${shellWord(sql)}` };
      try {
        // The daily panel asks newest first, so an answer cut at the limit loses the oldest days.
        const result = await this.slot(() =>
          source.sql({ sql, since: `${filter.days}d`, max_rows: SQL_MAX_ROWS }),
        );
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
    };
    await Promise.all(INSIGHT_PANELS.map(run));
    // In the panels' own order, whatever order they answered in.
    view.panels = Object.fromEntries(
      INSIGHT_PANELS.flatMap((p) => (view.panels[p] ? [[p, view.panels[p]]] : [])),
    );
    return view;
  }
}
