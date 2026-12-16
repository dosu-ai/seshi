/** Sessions, events and search results as lines of text written for a model (and a person) to
 * read: what `seshi mcp`'s tools answer, and `seshi sessions recent|read` print. Plain text,
 * one thing a line, nothing a terminal would style. docs/seshi/session-tools.md. */
import { parseDuration } from "@seshi/config";
import type {
  SearchResult,
  SearchResults,
  SessionEvent,
  SessionEvents,
  SessionHeader,
  SessionList,
  SessionSummary,
} from "@seshi/model";
import { printable } from "./cli/style";

/** An instant to the second, UTC. */
export function utc(iso: string | undefined): string {
  if (iso === undefined) return "?";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 19)}Z` : iso;
}

const count = (n: number) => n.toLocaleString("en-US");

/** `repo@branch`, the project when there is no repo, or nothing. */
function where(s: { repo?: string; project?: string; branch?: string }): string | undefined {
  const place = s.repo ?? s.project;
  if (place === undefined) return s.branch === undefined ? undefined : `@${s.branch}`;
  return s.branch === undefined ? place : `${place}@${s.branch}`;
}

function labelsText(labels: Record<string, string> | undefined): string | undefined {
  const entries = Object.entries(labels ?? {});
  return entries.length === 0 ? undefined : entries.map(([k, v]) => `${k}=${v}`).join(" ");
}

function span(started: string | undefined, ended: string | undefined): string {
  if (started === undefined && ended === undefined) return "";
  const end = ended === undefined ? "?" : utc(ended);
  // The same day: only the time again.
  const short =
    started !== undefined && ended !== undefined && utc(started).slice(0, 10) === end.slice(0, 10)
      ? end.slice(11)
      : end;
  return `${utc(started)} → ${short}`;
}

/** `owner/archive_id · agent · repo@branch · started → ended · models · labels`. */
export function summaryLine(s: SessionSummary): string {
  return printable(
    [
      `${s.owner}/${s.archive_id}`,
      `${s.format}/${s.session_id}`,
      where(s),
      span(s.started_at, s.ended_at) || `updated ${utc(s.updated_at)}`,
      s.models && s.models.length > 0 ? s.models.join(",") : undefined,
      labelsText(s.labels),
      s.visibility === "owner" ? "owner-only" : undefined,
    ]
      .filter((p) => p !== undefined && p !== "")
      .join(" · "),
  );
}

export function listLines(list: SessionList): string[] {
  const lines = list.sessions.map(summaryLine);
  if (lines.length === 0) lines.push("no sessions match");
  lines.push(list.cursor === undefined ? "end" : `after: ${list.cursor}`);
  return lines;
}

function tokensText(header: SessionHeader): string {
  const t = header.tokens;
  return [
    `in ${count(t.input_tokens)}`,
    `out ${count(t.output_tokens)}`,
    ...(t.cache_read_input_tokens > 0 ? [`cache read ${count(t.cache_read_input_tokens)}`] : []),
    ...(t.cache_creation_input_tokens > 0
      ? [`cache write ${count(t.cache_creation_input_tokens)}`]
      : []),
    ...(t.reasoning_tokens > 0 ? [`reasoning ${count(t.reasoning_tokens)}`] : []),
  ].join(", ");
}

/** `cost $1.24`, `cost $1.24 (3 calls unpriced)`, or nothing when no call has a price. */
function costText(h: SessionHeader): string | undefined {
  const unpriced =
    h.unpriced_calls > 0
      ? `${count(h.unpriced_calls)} call${h.unpriced_calls === 1 ? "" : "s"} unpriced`
      : undefined;
  if (h.cost_usd <= 0) return unpriced;
  const usd = h.cost_usd < 0.01 ? "<$0.01" : `$${h.cost_usd.toFixed(2)}`;
  return unpriced ? `cost ${usd} (${unpriced})` : `cost ${usd}`;
}

/** How a header names the session. `archive` (agents, through MCP): `owner/archive_id`, what
 * `read_session` takes, then `format/session_id`. `typed` (the CLI): the `format/session_id`
 * people type and see in listings, then the owner; the archive id moves to the second line. */
export type HeaderIds = "archive" | "typed";

export function headerLines(h: SessionHeader, ids: HeaderIds = "archive"): string[] {
  return [
    printable(
      [
        ...(ids === "typed"
          ? [`session ${h.format}/${h.session_id}`, `owner ${h.owner}`]
          : [`session ${h.owner}/${h.archive_id}`, `${h.format}/${h.session_id}`]),
        h.harness !== undefined && h.harness !== h.format ? `harness ${h.harness}` : undefined,
        where(h),
        span(h.started_at, h.ended_at) || undefined,
        labelsText(h.labels),
      ]
        .filter((p) => p !== undefined)
        .join(" · "),
    ),
    printable(
      [
        `${count(h.events)} events in ${h.traces} trace${h.traces === 1 ? "" : "s"}`,
        ...(ids === "typed" ? [`archive ${h.owner}/${h.archive_id}`] : []),
        `head ${h.head}`,
        h.models.length > 0 ? `models ${h.models.join(", ")}` : undefined,
        h.llm_calls > 0
          ? `${count(h.llm_calls)} model calls${
              Object.values(h.tokens).some((n) => n > 0) ? ` (tokens ${tokensText(h)})` : ""
            }`
          : undefined,
        costText(h),
      ]
        .filter((p) => p !== undefined)
        .join(" · "),
    ),
  ];
}

/** `#212 tool_result Bash  ok=0  2026-11-25T10:02:41Z  FAIL … [+18,422 chars]`, with any
 * further lines of the text indented under it. */
export function eventLines(e: SessionEvent): string[] {
  const head = [
    `#${e.seq}`,
    e.role.padEnd(11),
    ...(e.tool_name !== undefined ? [printable(e.tool_name)] : []),
    ...(e.ok !== undefined ? [`ok=${e.ok ? 1 : 0}`] : []),
    utc(e.timestamp),
  ].join(" ");
  const offset = e.offset !== undefined && e.offset > 0 ? `[from char ${count(e.offset)}] ` : "";
  const cut = e.cut !== undefined && e.cut > 0 ? ` [+${count(e.cut)} chars]` : "";
  // A trailing newline (most tool output ends with one) would print an empty line.
  const text = `${offset}${e.text.replace(/\n+$/, "")}${cut}`;
  const [first, ...rest] = text.split("\n");
  return [`${head}  ${printable(first ?? "")}`, ...rest.map((l) => `    ${printable(l)}`)];
}

export function eventsLines(read: SessionEvents, ids: HeaderIds = "archive"): string[] {
  const lines = headerLines(read.session, ids);
  const piece = read.next_offset !== undefined || read.events[0]?.offset !== undefined;
  lines.push(
    piece
      ? `event #${read.from}, from character ${count(read.events[0]?.offset ?? 0)}`
      : `events #${read.from} to #${Math.max(read.from, read.to - 1)} (${read.mode})`,
  );
  for (const e of read.events) lines.push(...eventLines(e));
  if (read.events.length === 0) lines.push("no events in this range");
  if (piece) {
    lines.push(
      read.next_offset !== undefined
        ? `next_offset: ${read.next_offset} (event ${read.from}, offset ${read.next_offset})`
        : "end of event",
    );
  }
  lines.push(read.next === undefined ? "end" : `next: ${read.next}`);
  return lines;
}

/** One result: its session's line, then each match as `#seq role tool: excerpt`, where `seq` is
 * the event's place in the session (read_session's `around`). */
export function searchResultLines(r: SearchResult): string[] {
  const lines = [
    `${summaryLine(r)} · score ${r.score} · ${r.hits} match${r.hits === 1 ? "" : "es"}`,
  ];
  for (const m of r.matches) {
    const label = m.tool_name === undefined ? m.role : `${m.role} ${m.tool_name}`;
    lines.push(printable(`  #${m.seq} ${label}: ${m.snippet.replace(/\s+/g, " ")}`));
  }
  return lines;
}

/** The answer's summary (the total, the cursor for the next page, `capped`, `partial`), then
 * its results. The summary comes first because an MCP result is cut at its end when it is too
 * long (`capped()` in mcp/tools.ts): twenty results with five matches each are, and the cursor
 * and the flags would go with the last of them. */
export function searchLines(results: SearchResults): string[] {
  const summary = `${results.capped ? "at least " : ""}${results.total} session${results.total === 1 ? "" : "s"} match${
    results.cursor !== undefined ? ` · more after cursor ${results.cursor}` : ""
  }${results.capped ? " · capped" : ""}${
    results.partial ? " · partial: sessions uploaded in the last minutes may be missing" : ""
  }`;
  const lines = results.results.flatMap(searchResultLines);
  // A cursor past the last match: the total above is of every page.
  if (lines.length === 0 && results.total > 0) lines.push("no sessions on this page");
  return [summary, ...lines];
}

/** A date or an RFC 3339 time, whole: `Date.parse` alone reads `7` as July 2001, and
 * `2026-11-01junk` as June 11. */
const ISO_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/;

/** A date or an RFC 3339 time as milliseconds; undefined for anything else, or a day its month
 * doesn't have. */
export function timeMs(value: string): number | undefined {
  const day = ISO_TIME.exec(value);
  if (!day) return undefined;
  const [year, month, date] = [Number(day[1]), Number(day[2]) - 1, Number(day[3])];
  const check = new Date(Date.UTC(year, month, date));
  if (check.getUTCMonth() !== month || check.getUTCDate() !== date) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** A time a person or an agent gave (RFC 3339, a date) or an age back from `now` (`7d`, `24h`),
 * as RFC 3339; undefined for neither. */
export function timeOrAge(value: string, now: Date): string | undefined {
  const ago = parseDuration(value);
  if (ago !== undefined) return new Date(now.getTime() - ago).toISOString();
  const ms = timeMs(value);
  return ms === undefined ? undefined : new Date(ms).toISOString();
}
