import { INSIGHT_DAYS, type InsightPanelView, type InsightsView } from "../types";
import { api } from "./api";
import { conversationRefHref } from "./browse";
import { h, replace } from "./dom";
import { when } from "./text";

interface Filters {
  days: number;
  agent: string;
  repo: string;
}

const filters: Filters = { days: 30, agent: "", repo: "" };

/** Models get a series color in order of spend; the rest fold into Other. */
const SERIES = 4;

const SVG = "http://www.w3.org/2000/svg";

function svg(tag: string, attrs: Record<string, string | number>, ...children: Node[]): SVGElement {
  const el = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
  for (const child of children) el.appendChild(child);
  return el;
}

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0) || 0);

function usd(v: unknown): string {
  if (v === null || v === undefined) return "—";
  const n = num(v);
  if (n > 0 && n < 0.01) return "<$0.01";
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function count(v: unknown): string {
  return num(v).toLocaleString();
}

function compact(v: unknown): string {
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(
    num(v),
  );
}

/** A panel's rows as objects, by its column names. */
function rowsOf(panel: InsightPanelView | undefined): Record<string, unknown>[] {
  if (!panel?.rows || !panel.columns) return [];
  const columns = panel.columns;
  return panel.rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]])));
}

/** The statement behind a panel, as `seshi sql` takes it, with a copy button. */
function sqlOf(panel: InsightPanelView | undefined): HTMLElement | null {
  if (!panel) return null;
  const command = panel.command;
  const copy = h(
    "button",
    {
      type: "button",
      class: "small",
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(command);
          copy.textContent = "Copied";
        } catch {
          copy.textContent = "Copy failed: select the text";
        }
      },
    },
    "Copy",
  );
  return h(
    "details",
    { class: "sql" },
    h("summary", null, "SQL"),
    h("pre", null, panel.sql),
    h(
      "div",
      { class: "sql-run small muted" },
      "Copy it as a ",
      h("code", null, "seshi sql"),
      " command: ",
      copy,
    ),
  );
}

function card(
  title: string,
  panel: InsightPanelView | undefined,
  ...body: Parameters<typeof h>[2][]
) {
  return h(
    "section",
    { class: "card" },
    h("div", { class: "card-head" }, h("h2", null, title), sqlOf(panel)),
    panel?.error
      ? h("p", { class: "panel-error", role: "alert" }, `Could not answer: ${panel.error}`)
      : body,
    panel?.truncated
      ? h(
          "p",
          { class: "small muted" },
          "The answer hit its row limit, so some rows (for spend per day, the oldest days) are missing.",
        )
      : null,
  );
}

function tile(label: string, value: string, sub: string): HTMLElement {
  return h(
    "div",
    { class: "tile" },
    h("span", { class: "small muted" }, label),
    h("span", { class: "tile-value" }, value),
    h("span", { class: "small muted" }, sub),
  );
}

function totals(view: InsightsView): HTMLElement {
  const panel = view.panels.totals;
  const t = rowsOf(panel)[0] ?? {};
  if (panel?.error) return card("Totals", panel);
  const unpriced = num(t.unpriced);
  return h(
    "section",
    { class: "totals", "aria-label": "Totals" },
    h("div", { class: "card-head" }, h("h2", null, "Totals"), sqlOf(panel)),
    h(
      "div",
      { class: "tiles" },
      tile(
        "Spend",
        usd(t.usd ?? (num(t.calls) > 0 ? null : 0)),
        unpriced > 0 ? `${count(unpriced)} calls unpriced` : "every call priced",
      ),
      tile("Sessions", count(t.sessions), "with model calls"),
      tile("Model calls", count(t.calls), `in the last ${view.days} days`),
      tile("Tokens", compact(t.tokens), "input, output and cache"),
    ),
  );
}

/** The models in order of spend, then calls: the first `SERIES` keep their own color. */
function seriesOf(view: InsightsView): Map<string, number> {
  const order = new Map<string, number>();
  for (const [i, m] of rowsOf(view.panels.models).entries()) {
    if (i < SERIES) order.set(String(m.model), i + 1);
  }
  return order;
}

const seriesClass = (series: Map<string, number>, model: string) =>
  `series-${series.get(model) ?? "other"}`;

/** UTC days from `days` ago to today, as `YYYY-MM-DD`: the window starts `days` days before now,
 * partway through that first day. */
function daysOf(days: number): string[] {
  const today = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  return Array.from({ length: days + 1 }, (_, i) =>
    new Date(today - (days - i) * 86_400_000).toISOString().slice(0, 10),
  );
}

function niceMax(max: number): number {
  if (max <= 0) return 1;
  const step = 10 ** Math.floor(Math.log10(max));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * step >= max) return m * step;
  return 10 * step;
}

function daily(view: InsightsView): HTMLElement {
  const panel = view.panels.daily;
  const series = seriesOf(view);
  const rows = rowsOf(panel);
  const days = daysOf(view.days);
  const byDay = new Map<string, { model: string; usd: number }[]>();
  for (const r of rows) {
    if (r.usd === null || r.usd === undefined) continue;
    const list = byDay.get(String(r.day)) ?? [];
    list.push({ model: String(r.model), usd: num(r.usd) });
    byDay.set(String(r.day), list);
  }
  const totalsByDay = days.map((d) => (byDay.get(d) ?? []).reduce((s, x) => s + x.usd, 0));
  const max = niceMax(Math.max(0, ...totalsByDay));
  const W = 720;
  const H = 220;
  const left = 48;
  const top = 8;
  const bottom = 196;
  const step = (W - left) / days.length;
  const bar = Math.max(1, step - Math.min(6, step * 0.25));
  const chart = svg("svg", {
    viewBox: `0 0 ${W} ${H}`,
    role: "img",
    "aria-label": `Spend per day by model over the last ${view.days} days, in USD`,
    class: "chart",
  });
  for (const f of [0, 0.5, 1]) {
    const y = bottom - f * (bottom - top);
    chart.appendChild(svg("line", { x1: left, x2: W, y1: y, y2: y, class: "grid" }));
    chart.appendChild(
      svg(
        "text",
        { x: left - 6, y: y + 4, "text-anchor": "end", class: "axis" },
        document.createTextNode(usd(f * max)),
      ),
    );
  }
  for (const [i, d] of days.entries()) {
    let y = bottom;
    // Biggest series at the bottom, in the series' fixed order; Other on top.
    const parts = (byDay.get(d) ?? []).sort(
      (a, b) => (series.get(a.model) ?? SERIES + 1) - (series.get(b.model) ?? SERIES + 1),
    );
    for (const p of parts) {
      const height = (p.usd / max) * (bottom - top);
      if (height <= 0) continue;
      const rect = svg(
        "rect",
        {
          x: left + i * step,
          y: y - height + 1,
          width: bar,
          height: Math.max(1, height - 2),
          rx: 2,
          class: seriesClass(series, p.model),
        },
        svg("title", {}, document.createTextNode(`${d} · ${p.model} · ${usd(p.usd)}`)),
      );
      chart.appendChild(rect);
      y -= height;
    }
  }
  chart.appendChild(
    svg("text", { x: left, y: H - 6, class: "axis" }, document.createTextNode(days[0] ?? "")),
  );
  chart.appendChild(
    svg(
      "text",
      { x: W, y: H - 6, "text-anchor": "end", class: "axis" },
      document.createTextNode(days.at(-1) ?? ""),
    ),
  );
  const legend = h(
    "ul",
    { class: "legend small" },
    [...series.keys()].map((m) =>
      h(
        "li",
        null,
        h("span", { class: `swatch ${seriesClass(series, m)}`, "aria-hidden": "true" }),
        m,
      ),
    ),
    rowsOf(view.panels.models).length > SERIES
      ? h(
          "li",
          null,
          h("span", { class: "swatch series-other", "aria-hidden": "true" }),
          "Other models",
        )
      : null,
  );
  const priced = totalsByDay.some((t) => t > 0);
  return card(
    "Spend per day, by model",
    panel,
    priced ? [legend, chart] : h("p", { class: "muted" }, "No priced calls in this window."),
  );
}

function models(view: InsightsView): HTMLElement {
  const panel = view.panels.models;
  const series = seriesOf(view);
  const rows = rowsOf(panel);
  const top = Math.max(0, ...rows.map((r) => num(r.usd)));
  return card(
    "Models",
    panel,
    rows.length === 0
      ? h("p", { class: "muted" }, "No model calls in this window.")
      : h(
          "ul",
          { class: "models" },
          rows.map((r) => {
            const fill = h("span", { class: `fill ${seriesClass(series, String(r.model))}` });
            fill.style.width = `${top > 0 ? (num(r.usd) / top) * 100 : 0}%`;
            const unpriced = num(r.unpriced);
            return h(
              "li",
              null,
              h(
                "div",
                { class: "model-row" },
                h("span", { class: "mono" }, String(r.model ?? "unknown")),
                h("span", { class: "num" }, usd(r.usd)),
              ),
              h("span", { class: "meter", "aria-hidden": "true" }, fill),
              h(
                "span",
                { class: "small muted num" },
                `${count(r.calls)} calls · ${compact(r.tokens)} tokens${unpriced > 0 ? ` · ${count(unpriced)} unpriced` : ""}`,
              ),
            );
          }),
        ),
    // The models statement keeps the 20 with the most spend (`insightSql`'s LIMIT 20).
    rows.length >= 20
      ? h("p", { class: "small muted" }, "Showing the 20 models with the most spend.")
      : null,
  );
}

/** A time as `sql` answers it (SQLite's UTC text, DuckDB's `…+00`), as RFC 3339. */
function utc(value: unknown): string {
  return String(value)
    .replace(/^(\d{4}-\d\d-\d\d) /, "$1T")
    .replace(/\+00(:00)?$/, "Z")
    .replace(/(T[\d:.]+)$/, "$1Z");
}

function table(head: string[], numeric: number[], rows: (Node | string)[][]): HTMLElement {
  return h(
    "div",
    { class: "table-wrap" },
    h(
      "table",
      { class: "insight-table" },
      h(
        "thead",
        null,
        h(
          "tr",
          null,
          head.map((t, i) =>
            h("th", { scope: "col", class: numeric.includes(i) ? "num" : undefined }, t),
          ),
        ),
      ),
      h(
        "tbody",
        null,
        rows.map((r) =>
          h(
            "tr",
            null,
            r.map((c, i) => h("td", { class: numeric.includes(i) ? "num" : undefined }, c)),
          ),
        ),
      ),
    ),
  );
}

function sessions(view: InsightsView): HTMLElement {
  const panel = view.panels.sessions;
  const rows = rowsOf(panel);
  return card(
    "Most expensive sessions",
    panel,
    rows.length === 0
      ? h("p", { class: "muted" }, "No sessions with model calls in this window.")
      : table(
          ["Session", "Owner", "Repository", "Started", "Calls", "Tokens", "Cost"],
          [4, 5, 6],
          rows.map((r) => [
            h(
              "div",
              null,
              h(
                "a",
                {
                  href: conversationRefHref(
                    String(r.agent),
                    String(r.session_id),
                    r.owner ? String(r.owner) : undefined,
                  ),
                  class: "mono",
                },
                String(r.session_id),
              ),
              h("div", { class: "small muted" }, String(r.agent)),
            ),
            String(r.owner ?? ""),
            String(r.repo ?? "—"),
            r.started_at ? when(utc(r.started_at)) : "—",
            count(r.calls),
            compact(r.tokens),
            usd(r.usd),
          ]),
        ),
  );
}

function repos(view: InsightsView): HTMLElement {
  const panel = view.panels.repos;
  const rows = rowsOf(panel);
  return card(
    "Repositories",
    panel,
    rows.length === 0
      ? h("p", { class: "muted" }, "No model calls in this window.")
      : table(
          ["Repository", "Sessions", "Spend"],
          [1, 2],
          rows.map((r) => [String(r.repo ?? "no repository"), count(r.sessions), usd(r.usd)]),
        ),
  );
}

export function renderInsights(root: HTMLElement, isCurrent: () => boolean): void {
  const status = h("p", { class: "muted", role: "status" }, "Asking the index…");
  const where = h("p", { class: "muted small" });
  const body = h("div", { class: "insights" });
  const windowButtons = INSIGHT_DAYS.map((d) =>
    h(
      "button",
      {
        type: "button",
        "aria-pressed": String(filters.days === d),
        class: filters.days === d ? "current" : undefined,
        onclick: () => {
          filters.days = d;
          for (const [j, b] of windowButtons.entries()) {
            const on = INSIGHT_DAYS[j] === d;
            b.setAttribute("aria-pressed", String(on));
            b.className = on ? "current" : "";
          }
          void load();
        },
      },
      `${d}d`,
    ),
  );
  const agentSelect = h("select", {
    "aria-label": "Agent",
    onchange: (e: Event) => {
      filters.agent = (e.target as HTMLSelectElement).value;
      void load();
    },
  });
  const repoSelect = h("select", {
    "aria-label": "Repository",
    onchange: (e: Event) => {
      filters.repo = (e.target as HTMLSelectElement).value;
      void load();
    },
  });
  const refresh = h(
    "button",
    { type: "button", onclick: () => load() },
    h("span", { "aria-hidden": "true" }, "↻"),
    " Refresh",
  );

  replace(
    root,
    h(
      "section",
      { class: "list" },
      h(
        "div",
        { class: "toolbar" },
        h("div", { class: "segmented", role: "group", "aria-label": "Window" }, windowButtons),
        agentSelect,
        repoSelect,
        refresh,
      ),
      where,
      status,
      body,
    ),
  );

  /** The choices the index offers, and the one chosen even when this window has none of it, so
   * the select never shows "All" while a filter still applies. */
  function options(select: HTMLSelectElement, all: string, values: string[], chosen: string) {
    const shown = chosen && !values.includes(chosen) ? [...values, chosen].sort() : values;
    replace(
      select,
      h("option", { value: "" }, all),
      shown.map((v) => h("option", { value: v, selected: v === chosen }, v)),
    );
  }

  let asked = 0;
  async function load(): Promise<void> {
    const mine = ++asked;
    replace(status, "Asking the index…");
    let view: InsightsView;
    try {
      view = await api.insights(filters.days, filters.agent, filters.repo);
    } catch (err) {
      if (mine === asked && isCurrent()) {
        replace(status, `Could not load insights: ${(err as Error).message}`);
        replace(body);
      }
      return;
    }
    if (mine !== asked || !isCurrent()) return;
    const facets = rowsOf(view.panels.facets);
    const agents = [...new Set(facets.map((f) => String(f.agent ?? "")).filter(Boolean))].sort();
    const repoNames = [...new Set(facets.map((f) => String(f.repo ?? "")).filter(Boolean))].sort();
    options(agentSelect, "All agents", agents, filters.agent);
    options(repoSelect, "All repositories", repoNames, filters.repo);
    replace(
      where,
      `Model calls started in the last ${view.days} days, from the search index of ${view.where}`,
      view.as ? `, answered as ${view.as} (${view.role})` : "",
      view.index_updated_at ? `; the index caught up ${when(view.index_updated_at)}` : "",
      ". Costs are what the source reported, else estimates at list prices.",
    );
    if (view.error) {
      replace(status, h("span", { role: "alert" }, `Nothing to show: ${view.error}`));
      replace(body);
      return;
    }
    replace(status);
    replace(
      body,
      totals(view),
      h("div", { class: "row" }, daily(view), models(view)),
      h("div", { class: "row" }, sessions(view), repos(view)),
    );
  }

  void load();
}
