import type { BrowseFilter, BrowseResult, BrowseRow } from "../types";
import { api } from "./api";
import { h, replace, withMarkers } from "./dom";
import { sessionHref } from "./list";
import { when } from "./text";

interface State {
  q: string;
  agent: string;
  repo: string;
  since: string;
}

const state: State = { q: "", agent: "", repo: "", since: "30d" };
const WINDOWS = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "90d", label: "90d" },
  { id: "all", label: "All" },
] as const;

export function archiveHref(owner: string, archiveId: string): string {
  return `#/o/${encodeURIComponent(owner)}/${encodeURIComponent(archiveId)}`;
}

export function conversationRefHref(agent: string, sessionId: string, owner?: string): string {
  const base = `#/c/${encodeURIComponent(agent)}/${encodeURIComponent(sessionId)}`;
  return owner ? `${base}/${encodeURIComponent(owner)}` : base;
}

export function renderBrowse(root: HTMLElement, isCurrent: () => boolean): void {
  const status = h("p", { class: "muted", role: "status" }, "Loading sessions…");
  const where = h("p", { class: "muted small" });
  const body = h("tbody");
  const moreWrap = h("div", { class: "more-wrap" });

  let rows: BrowseRow[] = [];
  let cursor: string | undefined;
  let lastResult: BrowseResult | undefined;
  let seq = 0;

  const searchInput = h("input", {
    type: "search",
    class: "search-box",
    placeholder: "Full-text search across prompts, answers, tools…",
    "aria-label": "Search sessions",
    value: state.q,
  });

  const agentInput = h("input", {
    type: "text",
    class: "filter-input",
    placeholder: "Agent (e.g. claude-code, codex)",
    "aria-label": "Filter by agent",
    value: state.agent,
  });

  const repoInput = h("input", {
    type: "text",
    class: "filter-input",
    placeholder: "Repository",
    "aria-label": "Filter by repository",
    value: state.repo,
  });

  const windowSelect = h(
    "select",
    {
      "aria-label": "Window",
      onchange: (e: Event) => {
        state.since = (e.target as HTMLSelectElement).value;
        void load(false);
      },
    },
    WINDOWS.map((w) => h("option", { value: w.id, selected: state.since === w.id }, w.label)),
  );

  const searchBtn = h(
    "button",
    {
      type: "submit",
      class: "primary",
    },
    "Search",
  );

  const clearBtn = h(
    "button",
    {
      type: "button",
      onclick: () => {
        state.q = "";
        state.agent = "";
        state.repo = "";
        searchInput.value = "";
        agentInput.value = "";
        repoInput.value = "";
        void load(false);
      },
    },
    "Clear",
  );

  const refreshBtn = h(
    "button",
    {
      type: "button",
      onclick: () => void load(false),
    },
    h("span", { "aria-hidden": "true" }, "↻"),
    " Refresh",
  );

  const form = h(
    "form",
    {
      class: "toolbar",
      onsubmit: (e: Event) => {
        e.preventDefault();
        state.q = searchInput.value.trim();
        state.agent = agentInput.value.trim();
        state.repo = repoInput.value.trim();
        void load(false);
      },
    },
    searchInput,
    agentInput,
    repoInput,
    windowSelect,
    searchBtn,
    clearBtn,
    refreshBtn,
  );

  replace(
    root,
    h(
      "section",
      { class: "list" },
      form,
      where,
      status,
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "sessions" },
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              ["Agent", "Session", "Repository / Branch", "Models", "Active", "Inspect"].map((t) =>
                h("th", { scope: "col" }, t),
              ),
            ),
          ),
          body,
        ),
      ),
      moreWrap,
    ),
  );

  function renderRows(): void {
    const res = lastResult;
    if (!res) return;
    const srv = res.server;
    replace(
      where,
      srv.mode === "none"
        ? `No store connected (${srv.error ?? "not configured"}).`
        : `${srv.mode === "serverless" ? "Bucket" : "Server"} ${srv.where ?? ""}`,
      res.index_updated_at ? ` · index caught up ${when(res.index_updated_at)}` : "",
    );

    if (res.error) {
      replace(status, h("span", { role: "alert" }, `Could not load sessions: ${res.error}`));
      replace(body);
      replace(moreWrap);
      return;
    }

    if (rows.length === 0) {
      replace(
        status,
        res.mode === "search"
          ? `No sessions match "${res.q ?? ""}".`
          : "No sessions in this window. Try widening the window or pushing/seeding sessions.",
      );
      replace(body);
      replace(moreWrap);
      return;
    }

    replace(
      status,
      res.mode === "search"
        ? `${rows.length} matching session${rows.length === 1 ? "" : "s"} for "${res.q ?? ""}"`
        : `Showing ${rows.length} session${rows.length === 1 ? "" : "s"}${cursor ? " (more available)" : ""}`,
    );

    replace(
      body,
      rows.map((r) => {
        const href = archiveHref(r.owner, r.archive_id);
        const place = [r.repo ?? r.project, r.branch ? `@ ${r.branch}` : undefined]
          .filter(Boolean)
          .join(" ");
        const time = r.ended_at ?? r.started_at ?? r.updated_at;
        const snippetList =
          r.snippets && r.snippets.length > 0
            ? h(
                "ul",
                { class: "snippets small" },
                r.snippets.map((sn) =>
                  h(
                    "li",
                    null,
                    h("span", { class: "mono muted" }, `#${sn.seq} ${sn.role}: `),
                    withMarkers(sn.text),
                  ),
                ),
              )
            : null;
        return h(
          "tr",
          null,
          h("td", { class: "nowrap" }, r.agent),
          h(
            "td",
            { class: "id-cell" },
            h("div", { class: "mono" }, h("a", { href }, r.session_id)),
            h("div", { class: "small muted" }, r.owner),
            snippetList,
          ),
          h("td", { class: "mono small" }, place || "—"),
          h(
            "td",
            { class: "mono small" },
            r.models && r.models.length > 0 ? r.models.join(", ") : "—",
          ),
          h("td", { class: "small nowrap" }, time ? when(time) : "—"),
          h(
            "td",
            { class: "nowrap small" },
            h("a", { href }, "Transcript"),
            r.has_capture
              ? [" · ", h("a", { href: sessionHref(r.agent, r.session_id) }, "Doctor")]
              : null,
          ),
        );
      }),
    );

    if (cursor) {
      replace(
        moreWrap,
        h(
          "button",
          {
            type: "button",
            onclick: () => void load(true),
          },
          "Load more sessions",
        ),
      );
    } else {
      replace(moreWrap);
    }
  }

  async function load(append: boolean): Promise<void> {
    const mine = ++seq;
    replace(status, append ? "Loading more…" : "Loading sessions…");
    const filter: BrowseFilter = {
      since: state.since,
      limit: 50,
      ...(state.q ? { q: state.q } : {}),
      ...(state.agent ? { agent: state.agent } : {}),
      ...(state.repo ? { repo: state.repo } : {}),
      ...(append && cursor ? { after: cursor } : {}),
    };
    try {
      const res = await api.browse(filter);
      if (mine !== seq || !isCurrent()) return;
      lastResult = res;
      rows = append ? [...rows, ...res.sessions] : res.sessions;
      cursor = res.cursor;
      renderRows();
    } catch (err) {
      if (mine !== seq || !isCurrent()) return;
      replace(status, `Could not load sessions: ${(err as Error).message}`);
    }
  }

  void load(false);
}
