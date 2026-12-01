import type { Labels } from "./labels";
import type { EventRole } from "./schemas/trace";

/** How results are ordered: best match first (bm25 over the matching records, the default),
 * or the sessions most recently updated first. */
export type SearchSort = "relevance" | "recent";

export const SEARCH_SORTS: readonly SearchSort[] = ["relevance", "recent"];

/** The most of an event's text the index keeps: the rest is not searched (`read_session` reads
 * it, from the store). */
export const MAX_SEARCH_CHARS = 32 * 1024;

/** How much of each role's text the index keeps by default (`[search] max_chars`): tool output
 * and observations 8 KiB, which keeps an index of every role under 2.5 times one of prompts,
 * answers and tool calls alone (docs/seshi/session-tools.md, T5); 32 KiB for the rest. */
export const DEFAULT_SEARCH_MAX_CHARS: Readonly<Record<EventRole, number>> = {
  user: MAX_SEARCH_CHARS,
  assistant: MAX_SEARCH_CHARS,
  tool_call: MAX_SEARCH_CHARS,
  tool_result: 8 * 1024,
  system: MAX_SEARCH_CHARS,
  observation: 8 * 1024,
  reasoning: MAX_SEARCH_CHARS,
};

/** A search (F10.1): keywords plus filters. Every filter narrows; none widens what the caller
 * may read, which the server decides (F10.4). */
export interface SearchRequest {
  /** The keywords, matched per record (a prompt, an answer, one tool call). Words must all
   * appear in one record (in any order); `"a phrase"` must appear as written;
   * `word*` matches words that start with it; `a OR b` matches either; `-word` excludes
   * records with it. Case and accents are ignored. */
  q: string;
  /** Only this owner's sessions (`[auth.owner_aliases]` folded in). */
  owner?: string;
  /** Only sessions filed under this format or run by this agent (`origin_agent`). */
  agent?: string;
  /** Only sessions of this repository: the session's `repo` (its normalized remote), exactly
   * or as its last path segments (`widget` and `acme/widget` match `github.com/acme/widget`). A
   * session that has no `repo` (no remote) never matches. */
  repo?: string;
  branch?: string;
  /** Only sessions run by this harness: the meta record's `source` (`claude-code`, `cursor`). */
  harness?: string;
  /** Only sessions with this `agent_version`: the version of their harness they started on
   * (for Cursor, whose version comes from its hooks, the version at their latest upload). */
  agent_version?: string;
  /** Only sessions that used this model, among any they used. */
  model?: string;
  /** Only sessions carrying every one of these labels (`{ "dosu.project": "github.com/acme/app" }`):
   * keys and values exactly. `GET /v1/search` takes each as `label=key=value`. */
  labels?: Labels;
  /** Only sessions written through this source (`upload`, or a configured source id). */
  source?: string;
  /** Only records of these roles (`tool_result` for tool output, `user` for prompts). `GET
   * /v1/search` takes them comma-separated. */
  role?: EventRole[];
  /** Only records at or after this time (RFC 3339). Records without a timestamp use their
   * session's last update. */
  since?: string;
  /** Only records at or before this time (RFC 3339). */
  until?: string;
  sort?: SearchSort;
  /** Sessions per page: 1 to 100, 20 by default. */
  limit?: number;
  /** Matching records shown per session: 0 to 20, 3 by default. */
  matches?: number;
  /** The `cursor` of the previous page. */
  cursor?: string;
}

/** One matching record of a session: which trace and which of its events (`GET
 * /v1/sessions/{format}/{session_id}/trace?hash=` holds it at `events[event_index]`), and a short
 * excerpt around what matched. */
export interface SearchMatch {
  content_hash: string;
  event_index: number;
  /** The record's place in the session, from 0 across its traces: `read_session`'s `seq`, to
   * read around it. */
  seq: number;
  role: EventRole;
  tool_name?: string;
  timestamp?: string;
  /** Up to a few dozen words of the record around the match; `…` marks text left out. */
  snippet: string;
  /** Where the matched words are in `snippet`: `[start, end)` offsets in UTF-16 code units, as
   * JavaScript strings count them. */
  highlights: [number, number][];
}

/** A session as the search index holds it: who, where and when. */
export interface SessionSummary {
  owner: string;
  /** The format the session is filed under. */
  format: string;
  session_id: string;
  archive_id: string;
  origin_agent?: string;
  native_session_id?: string;
  project?: string;
  branch?: string;
  /** The repository's normalized remote (`github.com/acme/app`). */
  repo?: string;
  /** What ran the session: its meta record's `source`. */
  harness?: string;
  agent_version?: string;
  /** Every model the session used. */
  models?: string[];
  labels?: Labels;
  source_id?: string;
  visibility: "org" | "owner";
  started_at?: string;
  ended_at?: string;
  updated_at: string;
}

/** A session with records that match. */
export interface SearchResult extends SessionSummary {
  /** How well the session matched: higher is better, comparable within one answer only. */
  score: number;
  /** How many of its records matched. */
  hits: number;
  matches: SearchMatch[];
}

/** The index a search was answered from. */
export interface SearchIndexState {
  /** When the index first caught up with the change feed. */
  ready_at: string;
  /** When it last finished reading the change feed. */
  caught_up_at?: string;
  /** Sessions it holds. */
  sessions: number;
}

export interface SearchResults {
  query: string;
  /** Sessions that match, as the index holds them (the page may hold fewer: a session whose
   * owner or visibility changed since it was indexed is left out). */
  total: number;
  /** The index stopped counting at its cap (LanceDB's `max_scored_rows`): at least `total`
   * sessions match. Absent when `total` is exact. */
  capped?: true;
  /** The index left out the records committed since it last indexed, instead of scanning them
   * (LanceDB past `scan_rows`, during a large upload): sessions uploaded or replaced in the last
   * minutes may be missing, and `total` does not count them. Absent when nothing was left out. */
  partial?: true;
  /** The `cursor` given came with an answer that looked at every record, and the records not
   * indexed yet are now too many to scan (LanceDB, past twice `scan_rows`). The index alone
   * holds other sessions, so this is the first page again, read from the index alone, and not
   * the page asked for. It happens once at most while paging: the `cursor` of this answer is
   * always continued. Absent when the cursor was continued. */
  restarted?: true;
  results: SearchResult[];
  /** Pass as `cursor` for the next page; absent on the last. It also records how this answer
   * was read, and the next page is read the same way: the pages after a `partial` answer leave
   * out the records not indexed yet, and the pages after a whole one look at every record
   * (or start again, `restarted`). */
  cursor?: string;
  index: SearchIndexState;
}

/** Sessions by who, where and when, with no search words (`GET /v1/search/sessions`): those
 * the caller may read, newest first by `updated_at`. Every filter narrows. */
export interface SessionListRequest {
  /** Only this owner's sessions (`[auth.owner_aliases]` folded in). */
  owner?: string;
  /** Only sessions filed under this format or run by this agent (`origin_agent`). */
  agent?: string;
  /** As `SearchRequest.repo`: the normalized remote, or its last path segments. */
  repo?: string;
  branch?: string;
  harness?: string;
  agent_version?: string;
  /** Only sessions that used this model. */
  model?: string;
  /** Only sessions carrying every one of these labels. */
  labels?: Labels;
  source?: string;
  /** Sessions that overlap the window from `since` to `until` (RFC 3339): those that started
   * before `until` and ended after `since`. `since` defaults to 7 days ago, `until` to now. */
  since?: string;
  until?: string;
  /** Sessions per page: 1 to 100, 20 by default. */
  limit?: number;
  /** The `cursor` of the previous page. */
  after?: string;
}

export interface SessionList {
  sessions: SessionSummary[];
  /** The window the sessions overlap, as the server read it. */
  window: { since: string; until?: string };
  /** Pass as `after` for the next page; absent on the last. */
  cursor?: string;
  index: SearchIndexState;
}
