import type { SessionEvent, SessionEvents } from "@seshi/model";
import { api } from "./api";
import { h, replace, withMarkers } from "./dom";
import { sessionHref } from "./list";
import { fold, plural, when } from "./text";

export type ConversationTarget =
  | { kind: "archive"; owner: string; archiveId: string }
  | { kind: "session"; agent: string; sessionId: string; owner?: string };

const ROLES = ["all", "user", "assistant", "tool_call", "tool_result", "reasoning"] as const;
type RoleFilter = (typeof ROLES)[number];

const PAGE_SIZE = 100;
const FOLD_LINES = 16;

function formatCost(usd: number, unpriced: number): string {
  const parts: string[] = [];
  if (usd > 0) parts.push(usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`);
  if (unpriced > 0) parts.push(`${unpriced} unpriced`);
  return parts.length > 0 ? parts.join(" · ") : "—";
}

function eventCard(ev: SessionEvent): HTMLElement {
  const roleClass = `ev ev-${ev.role}${ev.ok === false ? " ev-error" : ""}`;
  const folded = fold(ev.text, FOLD_LINES);
  const pre = h("pre", { class: "ev-body" }, withMarkers(folded.head));
  const bodyWrap = h("div", null, pre);
  if (folded.folded) {
    let open = false;
    const toggle = h("button", { type: "button", class: "link small" });
    const updateLabel = () =>
      replace(toggle, open ? "Collapse" : `Show all ${plural(folded.lines, "line")}`);
    updateLabel();
    toggle.addEventListener("click", () => {
      open = !open;
      replace(pre, withMarkers(open ? ev.text : folded.head));
      updateLabel();
    });
    bodyWrap.append(toggle);
  }
  if (ev.cut && ev.cut > 0) {
    bodyWrap.append(
      h(
        "p",
        { class: "muted small" },
        `… ${ev.cut.toLocaleString("en-US")} more characters not shown (read with `,
        h("code", null, `--event ${ev.seq} --offset ${(ev.offset ?? 0) + ev.text.length}`),
        ")",
      ),
    );
  }
  return h(
    "article",
    { class: roleClass },
    h(
      "header",
      { class: "ev-head small" },
      h("span", { class: "mono muted" }, `#${ev.seq}`),
      h("strong", { class: "ev-role" }, ev.role),
      ev.tool_name ? h("code", { class: "ev-tool" }, ev.tool_name) : null,
      ev.ok === false ? h("span", { class: "badge tone-fail" }, "✗ error") : null,
      ev.timestamp ? h("span", { class: "muted" }, when(ev.timestamp)) : null,
    ),
    bodyWrap,
  );
}

export function renderConversation(
  root: HTMLElement,
  target: ConversationTarget,
  isCurrent: () => boolean,
): void {
  const status = h("p", { class: "muted", role: "status" }, "Loading transcript…");
  replace(root, status);

  let role: RoleFilter = "all";
  let events: SessionEvent[] = [];
  let headerData: (SessionEvents & { has_capture: boolean }) | undefined;
  let currentHead: string | undefined;
  let nextFrom: number | undefined;
  let seq = 0;

  const listEl = h("div", { class: "conversation-list" });
  const moreEl = h("div", { class: "more-wrap" });
  const filterBar = h("div", { class: "filters", role: "group", "aria-label": "Filter roles" });

  function drawFilters(): void {
    replace(
      filterBar,
      ROLES.map((r) =>
        h(
          "button",
          {
            type: "button",
            class: r === role ? "current" : undefined,
            "aria-pressed": String(r === role),
            onclick: () => {
              if (role === r) return;
              role = r;
              events = [];
              nextFrom = undefined;
              drawFilters();
              void load(0, false);
            },
          },
          r === "all" ? "All roles" : r,
        ),
      ),
    );
  }

  function renderAll(): void {
    if (!headerData) return;
    const s = headerData.session;
    const totalTokens =
      s.tokens.total_tokens ||
      s.tokens.input_tokens +
        s.tokens.output_tokens +
        s.tokens.cache_read_input_tokens +
        s.tokens.cache_creation_input_tokens;
    const place = [s.repo ?? s.project, s.branch ? `@ ${s.branch}` : undefined]
      .filter(Boolean)
      .join(" ");

    replace(
      root,
      h(
        "header",
        { class: "session-head" },
        h(
          "p",
          null,
          h("a", { href: "#/" }, "← Sessions"),
          headerData.has_capture
            ? [
                " · ",
                h("a", { href: sessionHref(s.format, s.session_id) }, "Open Doctor / Pipeline →"),
              ]
            : null,
        ),
        h(
          "div",
          { class: "title-row" },
          h("h1", null, s.format, " ", h("span", { class: "mono" }, s.session_id)),
          h(
            "button",
            {
              type: "button",
              onclick: () => {
                events = [];
                nextFrom = undefined;
                void load(0, false);
              },
            },
            h("span", { "aria-hidden": "true" }, "↻"),
            " Refresh",
          ),
        ),
        h(
          "dl",
          { class: "facts" },
          h("dt", null, "Owner"),
          h("dd", { class: "mono" }, s.owner),
          h("dt", null, "Repository"),
          h("dd", { class: "mono" }, place || "—"),
          h("dt", null, "Models"),
          h("dd", { class: "mono" }, s.models.length > 0 ? s.models.join(", ") : "—"),
          h("dt", null, "Usage"),
          h(
            "dd",
            null,
            `${s.events} events · ${s.llm_calls} calls · ${totalTokens.toLocaleString()} tokens · ${formatCost(s.cost_usd, s.unpriced_calls)}`,
          ),
        ),
      ),
      filterBar,
      status,
      listEl,
      moreEl,
    );
    drawFilters();
    renderEvents();
  }

  function renderEvents(): void {
    const total = headerData?.session.events ?? events.length;
    replace(
      status,
      events.length === 0 ? "No matching events." : `Showing ${events.length} of ${total} events`,
    );
    replace(listEl, events.map(eventCard));
    if (nextFrom !== undefined) {
      const from = nextFrom;
      replace(
        moreEl,
        h("button", { type: "button", onclick: () => void load(from, true) }, "Load more events"),
      );
    } else {
      replace(moreEl);
    }
  }

  async function load(from: number, append: boolean): Promise<void> {
    const mine = ++seq;
    if (!append) {
      currentHead = undefined;
      replace(moreEl);
    }
    replace(status, append ? "Loading more events…" : "Loading transcript…");
    try {
      const roles = role === "all" ? undefined : [role];
      const res = await api.archiveEvents(target, from, from + PAGE_SIZE, roles);
      if (mine !== seq || !isCurrent()) return;
      if (append && currentHead !== undefined && res.session.head !== currentHead) {
        events = [];
        nextFrom = undefined;
        currentHead = undefined;
        void load(0, false);
        return;
      }
      headerData = res;
      currentHead = res.session.head;
      events = append ? [...events, ...res.events] : res.events;
      nextFrom = res.next;
      if (!append) renderAll();
      else renderEvents();
    } catch (err) {
      if (mine !== seq || !isCurrent()) return;
      replace(
        root,
        h("p", null, h("a", { href: "#/" }, "← Sessions")),
        h("p", { role: "alert" }, (err as Error).message),
      );
    }
  }

  void load(0, false);
}
